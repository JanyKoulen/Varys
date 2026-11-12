import { afterEach, describe, expect, it, vi } from "vitest";
import { FRAME_SAMPLES } from "../../src/sensors/call-audio.js";
import { createSocketAudioPeer } from "../../src/sensors/socket-audio.js";

afterEach(() => {
  vi.useRealTimers();
});

function setup(options: { speaker?: boolean; backlog?: () => number; sampleRate?: number } = {}) {
  const sent: number[] = [];
  const heard: number[] = [];
  const peer = createSocketAudioPeer({
    sampleRate: options.sampleRate ?? 16_000,
    speaker: options.speaker ?? true,
    echoCancelling: false,
    send: (samples) => sent.push(...samples),
    ...(options.backlog === undefined ? {} : { backlog: options.backlog }),
  });
  peer.start({
    nextFrame: () => new Int16Array(FRAME_SAMPLES).fill(1000),
    heard: (samples) => heard.push(...samples),
  });
  return { peer, sent, heard };
}

describe("plain audio over a device's socket", () => {
  it("sends Varys's speech at the device's rate, in real time", async () => {
    vi.useFakeTimers();
    const t = setup();
    await vi.advanceTimersByTimeAsync(1000);
    // 120 ms of lead and a second of speech, at 16 kHz.
    expect(t.sent.length).toBeGreaterThanOrEqual(1920 + 15_900);
    expect(t.sent.length).toBeLessThanOrEqual(1920 + 16_000);
    expect(t.sent.at(-1)).toBe(1000);
    t.peer.close();
  });

  it("hands on what the device heard at 48 kHz", () => {
    const t = setup({ sampleRate: 24_000 });
    t.peer.hear(new Int16Array(480).fill(500));
    expect(t.heard.length).toBeGreaterThanOrEqual(958);
    expect(t.heard.at(-1)).toBe(500);
    t.peer.close();
  });

  it("sends nothing to a device without a speaker, or one that can't keep up", async () => {
    vi.useFakeTimers();
    const silent = setup({ speaker: false });
    let behind = 1;
    const slow = setup({ backlog: () => behind });
    await vi.advanceTimersByTimeAsync(500);
    expect(silent.sent).toEqual([]);
    expect(slow.sent).toEqual([]);
    behind = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(slow.sent.length).toBeGreaterThan(0);
    silent.peer.close();
    slow.peer.close();
  });

  it("stops when closed", async () => {
    vi.useFakeTimers();
    const t = setup();
    let closed = false;
    t.peer.onClose(() => {
      closed = true;
    });
    t.peer.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(closed).toBe(true);
    expect(t.sent).toEqual([]);
    t.peer.hear(new Int16Array(320));
    expect(t.heard).toEqual([]);
  });
});
