import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createControlClient } from "../../src/control/control-client.js";
import { controlFilePath } from "../../src/control/control-protocol.js";

/**
 * The client against a stand-in for Varys that answers badly: what a hook or MCP server sees
 * when Varys is half-stopped, out of date, or its control file is damaged.
 */
describe("control client, when Varys answers badly", () => {
  let home: string;
  let server: Server | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-client-"));
  });

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    server = undefined;
    await rm(home, { recursive: true, force: true });
  });

  /** Starts a stand-in for Varys and writes the control file pointing at it. */
  async function varys(listener: RequestListener) {
    server = createServer(listener);
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await writeFile(controlFilePath({ home }), JSON.stringify({ port, token: "t".repeat(64) }));
    return createControlClient({ home });
  }

  it("says the control file is damaged, and how to get a new one, when it is cut short or has the wrong fields", async () => {
    const client = createControlClient({ home });
    await writeFile(controlFilePath({ home }), '{"port": 4');
    await expect(client.say({ text: "hi" })).rejects.toThrow("control file (");
    await writeFile(controlFilePath({ home }), '{"port": "soon"}');
    await expect(client.say({ text: "hi" })).rejects.toThrow("control file (");
  });

  it("says Varys sent an invalid answer when it isn't the JSON asked for", async () => {
    const client = await varys((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("not json");
    });
    await expect(client.pair()).rejects.toThrow(
      "is another version. Restart it: `varys stop`, then `varys start`.",
    );
  });

  it("passes on Varys's own error, or its status when it gave none", async () => {
    let body = JSON.stringify({ error: "No camera is connected." });
    const client = await varys((_request, response) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(body);
    });
    await expect(client.say({ text: "hi" })).rejects.toThrow("No camera is connected.");
    body = "<html>oops</html>";
    await expect(client.say({ text: "hi" })).rejects.toThrow("answered HTTP 500 without a reason");
  });

  it("waits as long as Varys's own work can take, so a slow start isn't reported as failed", async () => {
    const client = await varys((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ text: "Started.", result: "Told it." }));
    });
    const waits: number[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      waits.push(ms);
      return new AbortController().signal;
    });
    try {
      await client.handOff({ project: "website", request: "check the PR" });
      await client.tell({ text: "use the staging database" });
      await client.say({ text: "x".repeat(2000) });
    } finally {
      timeout.mockRestore();
    }
    const [handOff = 0, tell = 0, say = 0] = waits;
    // `claude --bg` twice at 30 s, then passing the words on at up to 15 s.
    expect(handOff).toBeGreaterThan(75_000);
    // `codex queue` at up to 15 s.
    expect(tell).toBeGreaterThan(15_000);
    // 20 s to judge the moment, then two minutes or so of speech.
    expect(say).toBeGreaterThan(20_000 + (2000 / 15) * 1000);
  });

  it("asks for a restart when a Varys from before lessons is running", async () => {
    const client = await varys((_request, response) => {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unknown endpoint" }));
    });
    await expect(client.learn({ what: "voice" })).rejects.toThrow(
      "The running Varys is older than this command. Restart it",
    );
  });

  it("says Varys stopped when a lesson ends without its result", async () => {
    const updates: unknown[] = [];
    const client = await varys((_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(
        `${JSON.stringify({ update: { what: "voice", samples: 1, needed: 3, started: true } })}\n`,
      );
      response.write("half a line that is not json\n");
      response.end();
    });
    await expect(client.learn({ what: "voice" }, (update) => updates.push(update))).rejects.toThrow(
      "Varys stopped before the lesson ended.",
    );
    expect(updates).toEqual([{ what: "voice", samples: 1, needed: 3, started: true }]);
  });

  it("passes on an error a lesson ends with", async () => {
    const client = await varys((_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.end(`${JSON.stringify({ error: "No microphone is on." })}\n`);
    });
    await expect(client.learn({ what: "voice" })).rejects.toThrow("No microphone is on.");
  });

  it("keeps showing the view past a state it can't read, until Varys stops", async () => {
    const states: unknown[] = [];
    const client = await varys((_request, response) => {
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write(`${JSON.stringify({ voice: 42 })}\n`);
      response.end();
    });
    await expect(
      client.watch((state) => states.push(state), new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(states).toEqual([]);
  });
});
