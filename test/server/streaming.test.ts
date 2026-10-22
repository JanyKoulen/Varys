import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { audioStreamOf, silence } from "../../src/core/fakes.js";
import { encodeAudio, encodeFrame, playbackMessage } from "../../src/sensors/binary.js";
import { fakeJpeg } from "../sensors/fixtures.js";
import { messageQueue, ofType, openSocket, startTestServer, type TestServer } from "./helpers.js";

describe("sensor streaming", () => {
  let t: TestServer;
  let phone: WebSocket;
  let phoneMessages: ReturnType<typeof messageQueue>;
  let consoleMessages: ReturnType<typeof messageQueue>;
  let deviceId: string;
  const logged: string[] = [];

  beforeAll(async () => {
    t = await startTestServer({ addresses: ["192.168.1.50"], log: (line) => logged.push(line) });
    const consoleSocket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
    });
    consoleMessages = messageQueue(consoleSocket);
    consoleSocket.send(JSON.stringify({ type: "create-pairing" }));
    const { links } = await consoleMessages.next<{ links: string[] }>(ofType("pairing"));
    const pairingToken = new URL(links[0] ?? "").hash.replace("#pair=", "");

    phone = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, {
      ca: t.ca,
      origin: t.origin,
    });
    phoneMessages = messageQueue(phone);
    phone.send(JSON.stringify({ type: "pair", pairingToken, name: "Desk phone" }));
    ({ deviceId } = await phoneMessages.next<{ deviceId: string }>(ofType("paired")));
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("shows what the phone captures in the console", async () => {
    phone.send(JSON.stringify({ type: "status", camera: true, microphone: true }));
    for (;;) {
      const { devices } = await consoleMessages.next<{
        devices: Array<{ id: string; camera: boolean; microphone: boolean }>;
      }>(ofType("devices"));
      if (devices[0]?.camera) {
        expect(devices[0]).toMatchObject({ id: deviceId, camera: true, microphone: true });
        break;
      }
    }
  });

  it("hands out the latest camera frame", async () => {
    const jpeg = fakeJpeg(128);
    jpeg[100] = 7;
    phone.send(encodeFrame(jpeg));
    await expect
      .poll(() => t.server.frames.latestFrame(deviceId).then((frame) => [...frame]))
      .toEqual([...jpeg]);
  });

  it("passes microphone audio to listeners", async () => {
    const heard = new Promise<Int16Array>((resolve) => {
      const stop = t.server.microphones.onAudio(deviceId, (samples) => {
        stop();
        resolve(samples);
      });
    });
    phone.send(encodeAudio(Int16Array.from([1, -2, 3])));
    expect([...(await heard)]).toEqual([1, -2, 3]);
  });

  it("plays audio on the phone and waits until it has played", async () => {
    const done = t.server.speakers.play(deviceId, audioStreamOf([silence(480, 24_000)]));
    const chunk = await phoneMessages.next<Buffer>((message) => Buffer.isBuffer(message));
    expect(playbackMessage.parse(chunk)).toMatchObject({ sampleRate: 24_000, channels: 1 });
    const end = await phoneMessages.next<{ streamId: number }>(ofType("play-end"));
    phone.send(JSON.stringify({ type: "played", streamId: end.streamId }));
    await done;
  });

  it("logs when the phone ran out of speech partway through", async () => {
    const done = t.server.speakers.play(deviceId, audioStreamOf([silence(480, 24_000)]));
    const end = await phoneMessages.next<{ streamId: number }>(ofType("play-end"));
    phone.send(JSON.stringify({ type: "played", streamId: end.streamId, gaps: 2 }));
    await done;
    expect(logged).toContain(
      "Desk phone ran out of Varys's speech 2 times while playing it; the audio arrived too slowly",
    );
  });

  it("drops binary messages that are not frames or audio", async () => {
    phone.send(Buffer.from([1, 0x89, 0x50, 0x4e, 0x47]));
    phone.send(Buffer.from([7, 7, 7]));
    phone.send(JSON.stringify({ type: "status", camera: "yes" }));
    phone.send(JSON.stringify({ type: "status", camera: true, microphone: false }));
    await expect.poll(() => t.server.frames.latestFrame(deviceId)).toBeDefined();
    expect(phone.readyState).toBe(phone.OPEN);
  });
});
