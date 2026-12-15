import { createServer as createHttpServer, type RequestListener, type Server } from "node:http";
import { createServer as createHttpsServer, globalAgent } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { downloadFetch } from "../../src/core/download.js";
import { createSelfSignedCertificate } from "../../src/server/certificate.js";

const servers: Server[] = [];

/** Serves `handler` on this computer, and gives the server's address. */
async function serve(
  handler: RequestListener,
  server: Server = createHttpServer(),
  protocol = "http",
): Promise<string> {
  server.on("request", handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `${protocol}://127.0.0.1:${port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe("downloadFetch", () => {
  it("gives the status, headers and body as fetch does", async () => {
    const base = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream", "x-part": "one" });
      response.end("model bytes");
    });
    const answer = await downloadFetch(`${base}/model.onnx`, {});
    expect(answer.ok).toBe(true);
    expect(answer.headers.get("x-part")).toBe("one");
    expect(await answer.text()).toBe("model bytes");
  });

  it("gives an answer that isn't ok as it is", async () => {
    const base = await serve((_request, response) => {
      response.writeHead(404);
      response.end("not here");
    });
    const answer = await downloadFetch(`${base}/missing`, {});
    expect(answer.status).toBe(404);
    expect(answer.ok).toBe(false);
  });

  it("follows redirects to where the file is", async () => {
    const base = await serve((request, response) => {
      if (request.url === "/release") {
        response.writeHead(302, { location: "/storage/file" });
      } else if (request.url === "/storage/file") {
        response.writeHead(301, { location: `${base}/final` });
      } else {
        response.writeHead(200);
        response.write("the ");
      }
      response.end(request.url === "/final" ? "file" : undefined);
    });
    expect(await (await downloadFetch(`${base}/release`, {})).text()).toBe("the file");
  });

  it("gives up on a server that keeps sending the download on", async () => {
    const base = await serve((request, response) => {
      response.writeHead(302, { location: `${request.url}x` });
      response.end();
    });
    await expect(downloadFetch(`${base}/a`, {})).rejects.toThrow("more than 10 times");
  });

  it("never follows a secure address to an insecure one", async () => {
    const plain = await serve((_request, response) => response.end("swapped file"));
    const credentials = createSelfSignedCertificate({
      hostnames: ["localhost"],
      addresses: ["127.0.0.1"],
    });
    const secure = await serve(
      (_request, response) => {
        response.writeHead(302, { location: `${plain}/model.onnx` });
        response.end();
      },
      createHttpsServer(credentials),
      "https",
    );
    const trusted = globalAgent.options.ca;
    globalAgent.options.ca = credentials.cert;
    try {
      await expect(downloadFetch(`${secure}/model.onnx`, {})).rejects.toThrow(
        "sent the download on to an insecure address",
      );
    } finally {
      // The agent's options override each request's, so an `undefined` left here would replace
      // the `ca` of every later request in this worker with Node's default authorities.
      if (trusted === undefined) delete globalAgent.options.ca;
      else globalAgent.options.ca = trusted;
    }
  });

  it("reads a whole file to a slow reader from a server that closes the connection", async () => {
    const file = Buffer.alloc(4 * 1024 * 1024, 7);
    const base = await serve((_request, response) => {
      response.writeHead(200, { "content-length": file.length, connection: "close" });
      response.end(file);
    });
    const answer = await downloadFetch(`${base}/model.onnx`, {});
    const reader = answer.body?.getReader();
    let received = 0;
    for (;;) {
      const piece = await reader?.read();
      if (piece === undefined || piece.done) break;
      received += piece.value.byteLength;
      // The disk lags behind the network now and then.
      if (received % 7 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(received).toBe(file.length);
  });

  it("stops when the caller's signal aborts", async () => {
    const base = await serve((_request, response) => {
      response.writeHead(200);
      response.write("start");
    });
    const stop = new AbortController();
    const answer = await downloadFetch(`${base}/never-ends`, { signal: stop.signal });
    stop.abort();
    await expect(answer.text()).rejects.toThrow();
  });

  it("downloads only over http and https", async () => {
    await expect(downloadFetch("ftp://example.com/model.onnx", {})).rejects.toThrow(
      "can't come from a ftp: address",
    );
  });
});
