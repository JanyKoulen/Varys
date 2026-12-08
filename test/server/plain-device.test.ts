import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { encodeAudio, encodePhoto, KIND_AUDIO } from "../../src/sensors/binary.js";
import { fakeJpeg } from "../sensors/fixtures.js";
import { messageQueue, ofType, openSocket, startTestServer, type TestServer } from "./helpers.js";

/** A small board: no browser and no WebRTC, just the socket, a microphone and a speaker. */
describe("a device that streams plain audio", () => {
  let t: TestServer;
  let board: WebSocket;
  let deviceId: string;
  /** Every sample of Varys's speech the board was sent. */
  const played: number[] = [];

  beforeAll(async () => {
    t = await startTestServer({ addresses: ["192.168.1.50"] });
    const { links } = t.server.pairingLinks();
    const pairingToken = new URL(links[0] ?? "").hash.replace("#pair=", "");
    board = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, { ca: t.ca });
    const messages = messageQueue(board);
    board.send(JSON.stringify({ type: "pair", pairingToken, name: "Kitchen board" }));
    ({ deviceId } = await messages.next<{ deviceId: string }>(ofType("paired")));
    board.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const bytes = data as Buffer;
      expect(bytes[0]).toBe(KIND_AUDIO);
      for (let index = 1; index + 1 < bytes.length; index += 2) {
        played.push(bytes.readInt16LE(index));
      }
    });
    board.send(JSON.stringify({ type: "status", camera: false, microphone: true }));
    board.send(JSON.stringify({ type: "audio", sampleRate: 16_000, speaker: true }));
  });
  afterAll(async () => {
    board?.close();
    await t.cleanup();
  });

  it("is the place's microphone and speaker", async () => {
    await expect.poll(() => t.server.places.device("home", "microphone")?.id).toBe(deviceId);
    await expect.poll(() => t.server.places.device("home", "speaker")?.id).toBe(deviceId);
  });

  it("passes what its microphone hears to listeners, at 16 kHz", async () => {
    const heard: number[] = [];
    const stop = t.server.microphones.onAudio("home", (samples) => heard.push(...samples));
    // Half a second, in 20 ms pieces as a board would send them.
    for (let piece = 0; piece < 25; piece++) {
      board.send(encodeAudio(new Int16Array(320).fill(1000)));
    }
    // Handed on in 100 ms pieces, so the last piece may still be waiting.
    await expect.poll(() => heard.length).toBeGreaterThanOrEqual(6400);
    expect(Math.max(...heard.slice(1600))).toBe(1000);
    stop();
  });

  it("is sent Varys's speech at its own rate, as it plays", async () => {
    async function* speech() {
      yield { sampleRate: 24_000, channels: 1, samples: new Int16Array(4800).fill(2000) };
    }
    const started = Date.now();
    await t.server.speakers.play("home", speech());
    // A fifth of a second of speech at 16 kHz, after a lead of silence, in about real time.
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    await expect
      .poll(() => played.filter((sample) => sample === 2000).length)
      .toBeGreaterThan(3000);
    const first = played.findIndex((sample) => sample !== 0);
    expect(first).toBeGreaterThanOrEqual(1900);
  });

  it("is not Varys's speaker when it says it has none", async () => {
    board.send(JSON.stringify({ type: "status", camera: false, microphone: true, speaker: false }));
    await expect.poll(() => t.server.places.device("home", "speaker")?.id).not.toBe(deviceId);
    expect(t.server.places.device("home", "microphone")?.id).toBe(deviceId);
  });
});

/** A camera board that takes a full-quality photo when asked. */
describe("a device that takes photos", () => {
  let t: TestServer;
  let board: WebSocket;
  let deviceId: string;
  let messages: ReturnType<typeof messageQueue>;

  beforeAll(async () => {
    t = await startTestServer({ addresses: ["192.168.1.50"] });
    const { links } = t.server.pairingLinks();
    const pairingToken = new URL(links[0] ?? "").hash.replace("#pair=", "");
    board = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, { ca: t.ca });
    messages = messageQueue(board);
    board.send(JSON.stringify({ type: "pair", pairingToken, name: "Porch camera" }));
    ({ deviceId } = await messages.next<{ deviceId: string }>(ofType("paired")));
    board.send(
      JSON.stringify({
        type: "status",
        camera: true,
        microphone: false,
        speaker: false,
        photos: true,
      }),
    );
  });
  afterAll(async () => {
    board?.close();
    await t.cleanup();
  });

  it("is the place's camera", async () => {
    await expect.poll(() => t.server.places.device("home", "camera")?.id).toBe(deviceId);
  });

  it("is asked for a photo and sends back one larger than a frame may be", async () => {
    const photo = fakeJpeg(3_000_000);
    const preview = fakeJpeg(40_000);
    const taking = t.server.frames.takePhoto?.("home");
    const { photoId } = await messages.next<{ photoId: number }>(ofType("take-photo"));
    board.send(encodePhoto(photoId, photo, preview));
    const taken = await taking;
    expect(taken?.jpeg.byteLength).toBe(photo.byteLength);
    expect(taken?.preview.byteLength).toBe(preview.byteLength);
  });

  it("says when it couldn't take one", async () => {
    const taking = t.server.frames.takePhoto?.("home");
    const { photoId } = await messages.next<{ photoId: number }>(ofType("take-photo"));
    board.send(JSON.stringify({ type: "photo-failed", photoId, reason: "Lens cap on" }));
    await expect(taking).rejects.toThrow("Lens cap on");
  });
});
