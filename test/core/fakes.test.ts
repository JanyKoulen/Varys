import { describe, expect, it } from "vitest";
import {
  audioStreamOf,
  fakeAgent,
  fakeAudioSink,
  fakeAudioSource,
  fakeFrameSource,
  fakeLiveConversation,
  fakePersonDetector,
  fakeSpeechToText,
  fakeTextToSpeech,
  fakeWakeWord,
  silence,
} from "../../src/core/fakes.js";
import type { AgentRequest, WakeDetection } from "../../src/core/providers.js";

const request: AgentRequest = {
  runId: "run-1",
  prompt: "say hello",
  tools: [],
  persist: false,
  timeoutMs: 1000,
};

describe("provider fakes", () => {
  it("speech to text returns queued transcripts, then empty strings", async () => {
    const stt = fakeSpeechToText(["hello"]);
    expect(await stt.transcribe(new Int16Array(16))).toBe("hello");
    expect(await stt.transcribe(new Int16Array(16))).toBe("");
    expect(stt.heard).toHaveLength(2);
  });

  it("text to speech records what it was asked to say", async () => {
    const tts = fakeTextToSpeech();
    const sink = fakeAudioSink();
    await sink.play("speaker", await tts.synthesize("welcome back", "calm"));
    expect(tts.spoken).toEqual([{ text: "welcome back", voice: "calm" }]);
    expect(sink.played[0]?.deviceId).toBe("speaker");
    expect(sink.played[0]?.chunks[0]?.samples.length).toBeGreaterThan(0);
  });

  it("audio source delivers microphone audio per device until unsubscribed", () => {
    const source = fakeAudioSource();
    const received: number[] = [];
    const unsubscribe = source.onAudio("laptop-mic", (audio) => received.push(audio.length));
    source.emit("laptop-mic", new Int16Array(160));
    source.emit("phone-1", new Int16Array(320));
    unsubscribe();
    source.emit("laptop-mic", new Int16Array(160));
    expect(received).toEqual([160]);
  });

  it("audio sink drains a stream", async () => {
    const sink = fakeAudioSink();
    await sink.play("phone-1", audioStreamOf([silence(10), silence(20)]));
    expect(sink.played[0]?.chunks.map((chunk) => chunk.samples.length)).toEqual([10, 20]);
  });

  it("wake word notifies handlers until they unsubscribe", () => {
    const wakeWord = fakeWakeWord();
    const wakes: WakeDetection[] = [];
    const unsubscribe = wakeWord.onWake((wake) => wakes.push(wake));
    wakeWord.wake("laptop-mic", "2026-10-18T08:30:00.000Z");
    unsubscribe();
    wakeWord.wake("laptop-mic");
    expect(wakes).toEqual([{ deviceId: "laptop-mic", at: "2026-10-18T08:30:00.000Z" }]);
  });

  it("live conversation sessions end when closed", async () => {
    const live = fakeLiveConversation();
    const handedOn: string[] = [];
    const session = live.start({ userName: "alex", digest: "just got home" }, async (words) => {
      handedOn.push(words);
    });
    await live.sessions[0]?.handOff("open the playlist");
    expect(handedOn).toEqual(["open the playlist"]);
    await session.close();
    await session.ended;
    expect(live.sessions[0]?.closed).toBe(true);
  });

  it("person detector returns queued results, then no person", async () => {
    const detector = fakePersonDetector([{ person: true, score: 0.9 }]);
    expect(await detector.detect(new Uint8Array([0xff, 0xd8]))).toEqual({
      person: true,
      score: 0.9,
    });
    expect(await detector.detect(new Uint8Array([0xff, 0xd8]))).toEqual({
      person: false,
      score: 0,
    });
  });

  it("frame source returns the latest frame per device", async () => {
    const frames = fakeFrameSource({ cam: new Uint8Array([1]) });
    frames.setFrame("cam", new Uint8Array([2]));
    expect(await frames.latestFrame("cam")).toEqual(new Uint8Array([2]));
    await expect(frames.latestFrame("other")).rejects.toThrow("no frame");
  });

  it("agent records requests and returns the configured reply", async () => {
    const agent = fakeAgent((req) => ({ ok: true, spoken: `ran ${req.runId}` }), "test-agent");
    expect(agent.name).toBe("test-agent");
    expect(await agent.available()).toEqual({ ok: true });
    expect(await agent.run(request)).toEqual({ ok: true, spoken: "ran run-1" });
    expect(agent.requests).toEqual([request]);
  });
});
