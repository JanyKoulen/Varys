import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { encodeFrame } from "../../src/sensors/binary.js";
import { audioStreamOf } from "../fakes.js";
import { fakeJpeg } from "../sensors/fixtures.js";
import { dialVarys, peak, sine } from "./call-phone.js";
import { messageQueue, ofType, openSocket, startTestServer, type TestServer } from "./helpers.js";

describe("sensor streaming", () => {
  let t: TestServer;
  let phone: WebSocket;
  let phoneMessages: ReturnType<typeof messageQueue>;
  let consoleMessages: ReturnType<typeof messageQueue>;
  let deviceId: string;
  let call: Awaited<ReturnType<typeof dialVarys>>;
  const logged: string[] = [];

  beforeAll(async () => {
    t = await startTestServer({ addresses: ["192.168.1.50"], log: (line) => logged.push(line) });
    const consoleSocket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      headers: { cookie: t.cookie },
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
    await call?.hangUp();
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

  it("sets up the audio call the phone offers", async () => {
    let callId = 7;
    call = await dialVarys(async (sdp) => {
      callId += 1;
      phone.send(JSON.stringify({ type: "call-offer", callId, sdp }));
      const answer = await phoneMessages.next<{ callId: number; sdp: string }>(
        ofType("call-answer"),
      );
      expect(answer.callId).toBe(callId);
      return answer.sdp;
    });
  });

  it("passes what the phone's microphone hears to listeners, at 16 kHz", async () => {
    const heard: number[] = [];
    const stop = t.server.microphones.onAudio(deviceId, (samples) => heard.push(...samples));
    await call.say(sine(440, 400, 48_000));
    await expect.poll(() => heard.length, { timeout: 2000 }).toBeGreaterThanOrEqual(4800);
    stop();
    expect(peak(heard)).toBeGreaterThan(5000);
  });

  it("plays speech on the phone over the call and waits until it has played", async () => {
    const before = call.heard.length;
    const started = Date.now();
    await t.server.speakers.play(
      deviceId,
      audioStreamOf([{ sampleRate: 24_000, channels: 1, samples: sine(440, 500, 24_000) }]),
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    await expect
      .poll(() => peak(call.heard.slice(before)), { timeout: 2000 })
      .toBeGreaterThan(5000);
  });

  it("logs the times the phone filled in audio lost on the network", async () => {
    phone.send(JSON.stringify({ type: "audio-gaps", events: 2, ms: 60 }));
    await expect
      .poll(() => logged)
      .toContain("Desk phone lost Varys's audio on the network 2 times (60 ms filled in)");
  });

  it("drops binary messages that are not frames", async () => {
    phone.send(Buffer.from([1, 0x89, 0x50, 0x4e, 0x47]));
    phone.send(Buffer.from([7, 7, 7]));
    phone.send(JSON.stringify({ type: "status", camera: "yes" }));
    phone.send(JSON.stringify({ type: "status", camera: true, microphone: false }));
    await expect.poll(() => t.server.frames.latestFrame(deviceId)).toBeDefined();
    expect(phone.readyState).toBe(phone.OPEN);
  });
});
