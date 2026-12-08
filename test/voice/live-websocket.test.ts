import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { connectWebSocket } from "../../src/voice/live-conversation/openai.js";

// The live voice's real connection, against a WebSocket server on this computer.

let server: WebSocketServer | undefined;
afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  server = undefined;
});

async function listen(options: ConstructorParameters<typeof WebSocketServer>[0] = {}) {
  const started = new WebSocketServer({ host: "127.0.0.1", port: 0, ...options });
  server = started;
  await new Promise((resolve) => started.once("listening", resolve));
  return `ws://127.0.0.1:${(started.address() as AddressInfo).port}/v1/live/sessions`;
}

/** The socket's events, in the order they came. */
function record(url: string, headers: Record<string, string> = {}) {
  const events: string[] = [];
  const socket = connectWebSocket(url, headers);
  socket.onopen = () => events.push("open");
  socket.onmessage = (text) => events.push(`message ${text}`);
  socket.onerror = (error) => events.push(`error ${error.message}`);
  socket.onclose = () => events.push("close");
  return { socket, events };
}

describe("the live voice's connection", () => {
  it("says to check the key when the handshake is turned down, and closes once", async () => {
    // As OpenAI answers a wrong key: the handshake gets a 401 and never opens.
    const url = await listen({ verifyClient: (_info, done) => done(false, 401) });
    const { events } = record(url, { Authorization: "Bearer sk-wrong" });
    await vi.waitFor(() => expect(events).toContain("close"));
    expect(events).toEqual([
      "error could not connect to OpenAI GPT-Live; check the API key and the network",
      "close",
    ]);
  });

  it("sends the headers, passes text both ways and ends when the server closes", async () => {
    const url = await listen();
    const heard: string[] = [];
    let authorization: string | undefined;
    server?.on("connection", (peer, request) => {
      authorization = request.headers.authorization;
      peer.on("message", (data) => {
        heard.push(String(data));
        // Only text is a message; a binary frame isn't one the live voice reads.
        peer.send(Buffer.from([1, 2, 3]), { binary: true });
        peer.send('{"type":"session.started"}');
        peer.close();
      });
    });
    const { socket, events } = record(url, { Authorization: "Bearer sk-test" });
    socket.onopen = () => {
      events.push("open");
      socket.send('{"type":"session.start"}');
    };
    await vi.waitFor(() => expect(events).toContain("close"));
    expect(events).toEqual(["open", 'message {"type":"session.started"}', "close"]);
    expect(heard).toEqual(['{"type":"session.start"}']);
    expect(authorization).toBe("Bearer sk-test");
  });

  it("closes once when nothing listens there", async () => {
    const url = await listen();
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
    const { events } = record(url);
    await vi.waitFor(() => expect(events).toContain("close"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.filter((event) => event === "close")).toHaveLength(1);
    expect(events[0]).toBe(
      "error could not connect to OpenAI GPT-Live; check the API key and the network",
    );
  });

  it("ends as unable to connect, without throwing, when the key can't go in a header", async () => {
    // A key pasted with a curly quote: no header can carry it.
    const { events } = record("wss://127.0.0.1:9/v1/live/sessions", {
      Authorization: "Bearer sk-\u201cexample",
    });
    await vi.waitFor(() => expect(events).toContain("close"));
    expect(events).toEqual([
      "error could not connect to OpenAI GPT-Live; check the API key",
      "close",
    ]);
  });
});
