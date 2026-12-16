import { X509Certificate } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { consoleProtocols } from "../../src/console/protocol.js";
import { isLocalAddress } from "../../src/server/certificate.js";
import { lanAddresses } from "../../src/server/network.js";
import {
  closed,
  httpGet,
  httpsGet,
  messageQueue,
  ofType,
  openSocket,
  startTestServer,
  type TestServer,
} from "./helpers.js";

describe("https server", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("serves over TLS with the generated certificate", async () => {
    const res = await httpsGet(`${t.origin}/console/`, { ca: t.ca });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>console</title>");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("sends the computer to the console and everyone else to the sensor page", async () => {
    const local = await httpsGet(`${t.origin}/`, { ca: t.ca });
    expect(local.status).toBe(302);
    expect(local.headers.location).toBe("/console/");

    const rebound = await httpsGet(`${t.origin}/`, {
      ca: t.ca,
      headers: { Host: "evil.example" },
    });
    expect(rebound.headers.location).toBe("/sensor/");
  });

  it("hides the console from requests for other host names", async () => {
    const res = await httpsGet(`${t.origin}/console/`, {
      ca: t.ca,
      headers: { Host: `evil.example:${t.server.port}` },
    });
    expect(res.status).toBe(404);
  });

  it("hides the console from requests a proxy on this computer passed on", async () => {
    const proxied = { "X-Forwarded-For": "203.0.113.7" };
    expect((await httpsGet(`${t.origin}/console/`, { ca: t.ca, headers: proxied })).status).toBe(
      404,
    );
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: t.origin,
        protocols: t.protocols,
        headers: proxied,
      }),
    ).rejects.toThrow("403");
  });

  it("serves the sensor page to anyone", async () => {
    const res = await httpsGet(`${t.origin}/sensor/`, {
      ca: t.ca,
      headers: { Host: `192.168.1.50:${t.server.port}` },
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>sensors</title>");
  });

  it("gives anyone Varys's authority to trust, and nothing secret", async () => {
    const res = await httpsGet(`${t.origin}/varys.crt`, {
      ca: t.ca,
      headers: { Host: `192.168.1.50:${t.server.port}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-x509-ca-cert");
    expect(res.body).not.toContain("PRIVATE KEY");
    expect(Number(res.headers["content-length"])).toBe(new X509Certificate(t.ca).raw.length);
    expect(new X509Certificate(t.ca).ca).toBe(true);
  });

  it("rejects other methods and paths outside the pages", async () => {
    expect((await httpsGet(`${t.origin}/console/`, { ca: t.ca, method: "POST" })).status).toBe(405);
    expect(
      (await httpsGet(`${t.origin}/sensor/..%2f..%2fcerts/server.key`, { ca: t.ca })).status,
    ).toBe(404);
    expect((await httpsGet(`${t.origin}/nope`, { ca: t.ca })).status).toBe(404);
  });

  it("accepts console sockets from the console page and sends status", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    const messages = messageQueue(socket);
    expect(await messages.next(ofType("status"))).toEqual({ type: "status", sensorUrls: [] });

    socket.send("not json");
    socket.send(JSON.stringify({ type: "unknown" }));
    socket.send(JSON.stringify({ type: "refresh" }));
    expect(await messages.next(ofType("status"))).toEqual({ type: "status", sensorUrls: [] });
    socket.close();
  });

  it("closes console sockets that keep sending invalid messages", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    const done = closed(socket);
    for (let i = 0; i < 25; i++) socket.send("{");
    expect((await done).code).toBe(1008);
  });

  it("closes only the socket that sends a frame it can't take, and keeps serving", async () => {
    const consoleSocket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    const tooLarge = closed(consoleSocket);
    consoleSocket.send("x".repeat(128 * 1024));
    expect((await tooLarge).code).toBe(1009);

    // A device that hasn't paired yet, sending text that isn't UTF-8.
    const device = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, { ca: t.ca });
    const brokenText = closed(device);
    device.send(Buffer.from([0xff, 0xfe]), { binary: false });
    expect((await brokenText).code).toBe(1007);

    const again = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    await messageQueue(again).next(ofType("status"));
    again.close();
  });

  it("refuses console sockets without a matching origin", async () => {
    const url = `wss://localhost:${t.server.port}/ws/console`;
    await expect(openSocket(url, { ca: t.ca })).rejects.toThrow("403");
    await expect(openSocket(url, { ca: t.ca, origin: "https://evil.example" })).rejects.toThrow(
      "403",
    );
  });

  it("refuses console sockets for other host names", async () => {
    const host = `evil.example:${t.server.port}`;
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: `https://${host}`,
        protocols: t.protocols,
        headers: { Host: host },
      }),
    ).rejects.toThrow("403");
  });

  it("refuses unknown socket paths", async () => {
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/other`, { ca: t.ca, origin: t.origin }),
    ).rejects.toThrow("404");
  });
});

describe("plain http on the same port", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("serves the console to this computer without a certificate", async () => {
    expect(t.server.consoleUrl).toMatch(
      new RegExp(`^http://localhost:${t.server.port}/console/\\?key=[\\w-]{22}$`),
    );
    const res = await httpGet(`http://localhost:${t.server.port}/console/`);
    expect(res.status).toBe(200);
    expect(res.body).toContain("<title>console</title>");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    // HTTPS still answers on the same port.
    const secure = await httpsGet(`${t.origin}/console/`, { ca: t.ca });
    expect(secure.status).toBe(200);
  });

  it("lets in only console sockets that carry the key from the console's link", async () => {
    const origin = `http://localhost:${t.server.port}`;
    // The page holds nothing secret; it takes the key from its link itself.
    const page = await httpGet(t.server.consoleUrl);
    expect(page.status).toBe(200);
    expect(page.headers["set-cookie"]).toBeUndefined();
    const bare = await httpGet(`http://localhost:${t.server.port}/console?key=abc`);
    expect(bare.headers.location).toBe("/console/?key=abc");

    const key = new URL(t.server.consoleUrl).searchParams.get("key") ?? "";
    for (const protocols of [[], ["varys"], consoleProtocols("guessedguessedguessed00")]) {
      await expect(
        openSocket(`ws://localhost:${t.server.port}/ws/console`, {
          origin,
          protocols,
          // A cookie that carries the key lets nothing in.
          headers: { cookie: `varys-console=${key}` },
        }),
      ).rejects.toThrow("403");
    }
    const socket = await openSocket(`ws://localhost:${t.server.port}/ws/console`, {
      origin,
      protocols: t.protocols,
    });
    // Only Varys's own protocol is answered, never the key.
    expect(socket.protocol).toBe("varys");
    socket.close();
  });

  it("sends requests for other host names to https", async () => {
    const res = await httpGet(`http://localhost:${t.server.port}/where?x=1`, {
      headers: { Host: `192.168.1.50:${t.server.port}` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://192.168.1.50:${t.server.port}/where?x=1`);
    const bad = await httpGet(`http://localhost:${t.server.port}/`, {
      headers: { Host: "a b" },
    });
    expect(bad.status).toBe(400);
  });

  it("accepts console sockets from the http console page only", async () => {
    const origin = `http://localhost:${t.server.port}`;
    const socket = await openSocket(`ws://localhost:${t.server.port}/ws/console`, {
      origin,
      protocols: t.protocols,
    });
    const messages = messageQueue(socket);
    // Without TLS the first message can come in with the handshake, before the queue listens.
    socket.send(JSON.stringify({ type: "refresh" }));
    expect(await messages.next(ofType("status"))).toEqual({ type: "status", sensorUrls: [] });
    socket.close();

    // An https page can't open the plain socket, nor an http page the TLS one.
    await expect(
      openSocket(`ws://localhost:${t.server.port}/ws/console`, {
        origin: t.origin,
        protocols: t.protocols,
      }),
    ).rejects.toThrow("403");
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin,
        protocols: t.protocols,
      }),
    ).rejects.toThrow("403");
  });

  it("serves a phone the start of pairing over plain http, and nothing more", async () => {
    const headers = { Host: `192.168.1.50:${t.server.port}` };
    const page = await httpGet(`http://localhost:${t.server.port}/sensor/`, { headers });
    expect(page.status).toBe(200);
    // The page checks that the phone trusts the certificate at the https address.
    expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
    const certificate = await httpGet(`http://localhost:${t.server.port}/varys.crt`, { headers });
    expect(certificate.status).toBe(200);
    for (const path of ["/", "/console/", "/where"]) {
      const other = await httpGet(`http://localhost:${t.server.port}${path}`, { headers });
      expect(other.status).toBe(302);
    }
  });

  it("refuses plain sensor sockets for other host names", async () => {
    const host = `192.168.1.50:${t.server.port}`;
    await expect(
      openSocket(`ws://localhost:${t.server.port}/ws/sensor`, {
        origin: `http://${host}`,
        headers: { Host: host },
      }),
    ).rejects.toThrow("403");
  });
});

const [lanAddress] = lanAddresses();

describe.skipIf(lanAddress === undefined)("https server reached over the network", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer({ host: undefined, addresses: lanAddress ? [lanAddress] : [] });
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("hides the console even when the Host header says localhost", async () => {
    const host = `localhost:${t.server.port}`;
    const res = await httpsGet(`https://${lanAddress}:${t.server.port}/console/`, {
      headers: { Host: host },
    });
    expect(res.status).toBe(404);
    await expect(
      openSocket(`wss://${lanAddress}:${t.server.port}/ws/console`, {
        origin: `https://${host}`,
        headers: { Host: host },
      }),
    ).rejects.toThrow("403");
  });

  it("sends plain http from the network to https", async () => {
    const res = await httpGet(`http://${lanAddress}:${t.server.port}/console/`, {
      headers: { Host: `localhost:${t.server.port}` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://localhost:${t.server.port}/console/`);
  });

  it("serves the sensor page", async () => {
    // An address Varys's authority may vouch for gets its certificate; any other, such as a
    // container's, the one Varys signs itself.
    const ca = lanAddress !== undefined && isLocalAddress(lanAddress) ? t.ca : t.outside;
    expect(ca).toBeDefined();
    const res = await httpsGet(`https://${lanAddress}:${t.server.port}/sensor/`, { ca: ca ?? "" });
    expect(res.status).toBe(200);
    expect(t.server.sensorUrls).toEqual([`https://${lanAddress}:${t.server.port}/sensor/`]);
  });
});

describe("console device picker", () => {
  it("sends the places and keeps a device picked in the console", async () => {
    const saved: unknown[] = [];
    const t = await startTestServer({
      savePlace: async (...pick) => {
        saved.push(pick);
      },
    });
    try {
      const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: t.origin,
        protocols: t.protocols,
      });
      const messages = messageQueue(socket);
      expect(await messages.next(ofType("places"))).toMatchObject({
        places: [{ id: "home", chosen: {}, using: {}, options: { speaker: [] } }],
      });
      socket.send(
        JSON.stringify({ type: "use", place: "home", role: "camera", deviceId: "computer" }),
      );
      expect(await messages.next(ofType("places"))).toMatchObject({
        places: [{ id: "home", chosen: { camera: "This computer" } }],
      });
      expect(saved).toEqual([["home", "camera", "This computer"]]);
      socket.close();
    } finally {
      await t.cleanup();
    }
  });
});
