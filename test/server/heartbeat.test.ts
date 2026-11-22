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

// Short enough to keep the tests quick, long enough that a busy machine answers a ping in time.
const heartbeatMs = 100;
const rounds = (count: number) =>
  new Promise((resolve) => setTimeout(resolve, heartbeatMs * count));

/**
 * A socket like one whose phone leaves the network: it answers pings until `leave` is called,
 * or never when `answering` is false.
 */
function phone(
  url: string,
  origin: string,
  ca: string,
  cookie: string,
  answering = false,
): Promise<{ socket: WebSocket; leave: () => void }> {
  let answers = answering;
  return new Promise((resolve, reject) => {
    // With the console's cookie, as the console page has it.
    const socket = new WebSocket(url, { origin, ca, autoPong: false, headers: { cookie } });
    socket.on("ping", (data) => {
      if (answers) socket.pong(data);
    });
    socket.once("open", () =>
      resolve({
        socket,
        leave: () => {
          answers = false;
        },
      }),
    );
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
      headers: { cookie: t.cookie },
    });
    await rounds(3);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it("drops a socket that stops answering within two rounds", async () => {
    const { socket } = await phone(
      `wss://localhost:${t.server.port}/ws/console`,
      t.origin,
      t.ca,
      t.cookie,
    );
    const started = Date.now();
    await closed(socket);
    expect(Date.now() - started).toBeLessThan(heartbeatMs * 4);
    expect(lines).toContain("/ws/console socket stopped answering; dropped it");
  });

  it("lets go of a device that stops answering, so its roles move on", async () => {
    // It answers while it says hello, however long that takes, and only then stops.
    const { socket, leave } = await phone(
      `wss://localhost:${t.server.port}/ws/sensor`,
      t.origin,
      t.ca,
      t.cookie,
      true,
    );
    const messages = messageQueue(socket);
    socket.send(JSON.stringify({ type: "hello-local" }));
    await messages.next(ofType("welcome"));
    socket.send(JSON.stringify({ type: "status", camera: true, microphone: true }));
    await expect.poll(() => t.server.sensorStatus(COMPUTER_DEVICE_ID)?.camera).toBe(true);
    leave();
    await closed(socket);
    await expect.poll(() => t.server.sensorStatus(COMPUTER_DEVICE_ID)).toBeUndefined();
  });
});
