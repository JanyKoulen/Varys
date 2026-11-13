import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { COMPUTER_DEVICE_ID } from "../../src/sensors/protocol.js";
import {
  closed,
  messageQueue,
  ofType,
  openSocket,
  startTestServer,
  type TestServer,
} from "./helpers.js";

const heartbeatMs = 40;
const rounds = (count: number) =>
  new Promise((resolve) => setTimeout(resolve, heartbeatMs * count));

/** A socket like one whose phone left the network: it never answers a ping. */
function silent(url: string, origin: string, ca: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { origin, ca, autoPong: false });
    socket.once("open", () => resolve(socket));
    socket.on("error", reject);
  });
}

describe("heartbeat", () => {
  let t: TestServer;
  const lines: string[] = [];
  beforeAll(async () => {
    t = await startTestServer({ heartbeatMs, log: (line) => lines.push(line) });
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("keeps a socket that answers pings open", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
    });
    await rounds(5);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it("drops a socket that stops answering within two rounds", async () => {
    const socket = await silent(`wss://localhost:${t.server.port}/ws/console`, t.origin, t.ca);
    const started = Date.now();
    await closed(socket);
    expect(Date.now() - started).toBeLessThan(heartbeatMs * 4);
    expect(lines).toContain("/ws/console socket stopped answering; dropped it");
  });

  it("lets go of a device that stops answering, so its roles move on", async () => {
    const socket = await silent(`wss://localhost:${t.server.port}/ws/sensor`, t.origin, t.ca);
    const messages = messageQueue(socket);
    socket.send(JSON.stringify({ type: "hello-local" }));
    await messages.next(ofType("welcome"));
    socket.send(JSON.stringify({ type: "status", camera: true, microphone: true }));
    await expect.poll(() => t.server.sensorStatus(COMPUTER_DEVICE_ID)?.camera).toBe(true);
    await closed(socket);
    await expect.poll(() => t.server.sensorStatus(COMPUTER_DEVICE_ID)).toBeUndefined();
  });
});
