import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AudioSource, UserSaid, WakeDetection } from "../../src/core/index.js";
import {
  createCommandCapture,
  createCommandCaptureWith,
  type SpeakingSignal,
  withoutWakePhrase,
} from "../../src/voice/command-capture.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import type { SpeechDetector, SpeechSegment } from "../../src/voice/speech-detector.js";
import type { LocalWakeWord } from "../../src/voice/wake-word.js";

const chunkSize = 1600;
const wakeMarker = 1234;

const quiet = () => new Int16Array(chunkSize);
const loud = () => new Int16Array(chunkSize).fill(16000);
const wakeChunk = () => {
  const chunk = loud();
  chunk[0] = wakeMarker;
  return chunk;
};

function fakeAudioSource() {
  const handlers = new Map<string, (audio: Int16Array) => void>();
  const source: AudioSource = {
    onAudio(deviceId, handler) {
      handlers.set(deviceId, handler);
      return () => handlers.delete(deviceId);
    },
  };
  return {
    source,
    handlers,
    emit: (deviceId: string, ...chunks: Int16Array[]) => {
      for (const chunk of chunks) handlers.get(deviceId)?.(chunk);
    },
  };
}

/** Wakes on any chunk that starts with the marker sample. */
function fakeWakeWord() {
  const handlers = new Set<(wake: WakeDetection) => void>();
  const forgotten: string[] = [];
  let wakes = 0;
  const wakeWord: LocalWakeWord = {
    onWake(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    accept(deviceId, audio) {
      if (audio[0] !== wakeMarker) return;
      wakes++;
      const at = `2026-10-18T08:00:0${wakes}.000Z`;
      for (const handler of handlers) handler({ deviceId, at });
    },
    forget(deviceId) {
      forgotten.push(deviceId);
    },
  };
  return { wakeWord, forgotten };
}

/** Speech is any loud 100 ms block; one quiet block ends a segment. */
function fakeDetector(): SpeechDetector {
  let current: number[] = [];
  let start = 0;
  let position = 0;
  let speaking = false;
  const end = (): SpeechSegment => {
    speaking = false;
    const segment = { start, samples: Float32Array.from(current) };
    current = [];
    return segment;
  };
  return {
    get speaking() {
      return speaking;
    },
    accept(samples) {
      const segments: SpeechSegment[] = [];
      for (let offset = 0; offset < samples.length; offset += chunkSize) {
        const block = samples.subarray(offset, offset + chunkSize);
        if (block.some((sample) => Math.abs(sample) > 0.1)) {
          if (!speaking) start = position;
          speaking = true;
          current.push(...block);
        } else if (speaking) {
          segments.push(end());
        }
        position += block.length;
      }
      return segments;
    },
    flush() {
      return speaking ? [end()] : [];
    },
  };
}

function fakeSpeakingSignal() {
  const speaking = new Set<string>();
  const handlers = new Set<(deviceId: string, speaking: boolean) => void>();
  const signal: SpeakingSignal = {
    isSpeaking: (deviceId) => speaking.has(deviceId),
    onSpeaking(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  return {
    ...signal,
    handlers,
    set(deviceId: string, on: boolean) {
      if (on) speaking.add(deviceId);
      else speaking.delete(deviceId);
      for (const handler of handlers) handler(deviceId, on);
    },
  };
}

function setup(
  transcripts: Array<string | Error | Promise<string>>,
  now: () => number = Date.now,
  speaking?: SpeakingSignal,
) {
  const audio = fakeAudioSource();
  const { wakeWord, forgotten } = fakeWakeWord();
  const published: UserSaid[] = [];
  const errors: string[] = [];
  const heard: number[] = [];
  const listening: string[] = [];
  const capture = createCommandCaptureWith({
    audioSource: audio.source,
    wakeWord,
    speechToText: {
      async transcribe(pcm) {
        heard.push(pcm.length);
        const next = transcripts.shift();
        if (next === undefined) throw new Error("unexpected transcription");
        if (next instanceof Error) throw next;
        return next;
      },
    },
    publish: (event) => published.push(event),
    onError: (error, deviceId) => errors.push(`${deviceId}: ${(error as Error).message}`),
    onListening: (deviceId) => listening.push(deviceId),
    settings: { pauseMs: 800, listenTimeoutMs: 1000, maxCommandMs: 2000 },
    createDetector: fakeDetector,
    now,
    ...(speaking === undefined ? {} : { speaking }),
  });
  return { audio, capture, published, errors, heard, forgotten, listening };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("command capture", () => {
  it("publishes the command spoken in the same breath as the wake phrase", async () => {
    const { audio, capture, published, heard, listening } = setup([
      "Hey Varys, create a GitHub issue.",
    ]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", quiet(), quiet(), wakeChunk(), loud(), loud(), quiet());
    await flush();

    expect(published).toEqual([
      {
        type: "user_said",
        deviceId: "laptop-mic",
        at: "2026-10-18T08:00:01.000Z",
        transcript: "create a GitHub issue.",
      },
    ]);
    // The wake chunk comes from the pre-roll, so the transcript can include the whole phrase.
    expect(heard).toEqual([chunkSize * 3]);
    expect(listening).toEqual(["laptop-mic"]);
  });

  it("skips the wake phrase when the user pauses before the command", async () => {
    const { audio, capture, published, heard } = setup(["Open my pull requests."]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", quiet(), wakeChunk(), quiet(), quiet());
    audio.emit("laptop-mic", loud(), loud(), quiet());
    await flush();

    expect(published.map((event) => event.transcript)).toEqual(["Open my pull requests."]);
    // Only the command is transcribed; the speech that ended before the wake is dropped.
    expect(heard).toEqual([chunkSize * 2]);
  });

  it("keeps listening when a transcript holds only the wake phrase", async () => {
    let finishFirst: (text: string) => void = () => {};
    const first = new Promise<string>((resolve) => {
      finishFirst = resolve;
    });
    const { audio, capture, published, heard } = setup([first, "Turn on the lights."]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", wakeChunk(), loud(), quiet());
    // This arrives while the first segment is still being transcribed.
    audio.emit("laptop-mic", loud(), loud(), quiet());
    finishFirst("Hey Varys.");
    await flush();
    await flush();

    expect(published.map((event) => event.transcript)).toEqual(["Turn on the lights."]);
    expect(heard).toEqual([chunkSize * 2, chunkSize * 2]);
  });

  it("gives up quietly when no command follows", async () => {
    const { audio, capture, published, heard } = setup([]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", wakeChunk(), quiet());
    audio.emit("laptop-mic", ...Array.from({ length: 10 }, quiet));
    audio.emit("laptop-mic", loud(), quiet());
    await flush();

    expect(published).toEqual([]);
    expect(heard).toEqual([]);
  });

  it("cuts off a command that runs past the maximum length", async () => {
    const { audio, capture, published, heard } = setup(["Hey Varys, read me the whole news"]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", wakeChunk(), ...Array.from({ length: 25 }, loud));
    await flush();

    expect(published.map((event) => event.transcript)).toEqual(["read me the whole news"]);
    expect(heard).toEqual([chunkSize * 21]);
  });

  it("reports transcription failures and recovers for the next wake", async () => {
    const { audio, capture, published, errors } = setup([
      new Error("network down"),
      "Hey Varys, try again.",
    ]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", wakeChunk(), loud(), quiet());
    await flush();
    audio.emit("laptop-mic", wakeChunk(), loud(), quiet());
    await flush();

    expect(errors).toEqual(["laptop-mic: network down"]);
    expect(published.map((event) => event.transcript)).toEqual(["try again."]);
  });

  it("ignores a second wake while a command is being captured", async () => {
    const { audio, capture, published, heard } = setup(["Hey Varys, say hey Varys twice."]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", wakeChunk(), loud(), wakeChunk(), quiet());
    await flush();

    expect(heard).toHaveLength(1);
    expect(published.map((event) => event.at)).toEqual(["2026-10-18T08:00:01.000Z"]);
  });

  it("captures a second command that starts while the first is being transcribed", async () => {
    let finishFirst: (text: string) => void = () => {};
    const first = new Promise<string>((resolve) => {
      finishFirst = resolve;
    });
    const { audio, capture, published } = setup([first, "Hey Varys, and the lights."]);
    capture.listen("laptop-mic");

    audio.emit("laptop-mic", wakeChunk(), loud(), quiet());
    audio.emit("laptop-mic", quiet(), wakeChunk(), loud(), quiet());
    finishFirst("Hey Varys, music please.");
    await flush();
    await flush();

    expect(published.map((event) => [event.at, event.transcript])).toEqual([
      ["2026-10-18T08:00:01.000Z", "music please."],
      ["2026-10-18T08:00:02.000Z", "and the lights."],
    ]);
  });

  it("captures each device separately", async () => {
    const { audio, capture, published } = setup([
      "Hey Varys, kitchen lights.",
      "Hey Varys, desk lamp.",
    ]);
    capture.listen("phone");
    capture.listen("laptop-mic");

    audio.emit("phone", wakeChunk(), loud());
    audio.emit("laptop-mic", wakeChunk(), loud());
    audio.emit("phone", quiet());
    await flush();
    audio.emit("laptop-mic", quiet());
    await flush();

    expect(published.map((event) => [event.deviceId, event.transcript])).toEqual([
      ["phone", "kitchen lights."],
      ["laptop-mic", "desk lamp."],
    ]);
  });

  it("caps the transcript at the user_said limit", async () => {
    const { audio, capture, published } = setup([`Hey Varys, ${"a".repeat(3000)}`]);
    capture.listen("laptop-mic");
    audio.emit("laptop-mic", wakeChunk(), loud(), quiet());
    await flush();
    expect(published[0]?.transcript).toHaveLength(2000);
  });

  it("ignores wakes on a device while Varys is speaking there, and shortly after", async () => {
    let time = 0;
    const signal = fakeSpeakingSignal();
    const { audio, capture, published } = setup(["Hey Varys, next song."], () => time, signal);
    capture.listen("phone");

    signal.set("phone", true);
    audio.emit("phone", wakeChunk(), loud(), quiet());
    signal.set("phone", false);
    time += 500;
    audio.emit("phone", wakeChunk(), loud(), quiet());
    await flush();
    expect(published).toEqual([]);

    time += 300;
    audio.emit("phone", wakeChunk(), loud(), quiet());
    await flush();
    expect(published.map((event) => event.deviceId)).toEqual(["phone"]);
  });

  it("keeps listening on other devices while Varys speaks", async () => {
    const signal = fakeSpeakingSignal();
    const { audio, capture, published } = setup(["Hey Varys, lights off."], Date.now, signal);
    capture.listen("laptop-mic");

    signal.set("phone", true);
    audio.emit("laptop-mic", wakeChunk(), loud(), quiet());
    await flush();

    expect(published.map((event) => event.deviceId)).toEqual(["laptop-mic"]);
  });

  it("stops following the speaking signal on close", () => {
    const signal = fakeSpeakingSignal();
    const { capture } = setup([], Date.now, signal);
    expect(signal.handlers.size).toBe(1);
    capture.close();
    expect(signal.handlers.size).toBe(0);
  });

  it("stops listening to a device and forgets its wake word state", () => {
    const { audio, capture, forgotten } = setup([]);
    const stop = capture.listen("phone");
    expect(audio.handlers.has("phone")).toBe(true);
    stop();
    expect(audio.handlers.has("phone")).toBe(false);
    expect(forgotten).toEqual(["phone"]);
  });

  it("stops everything on close", () => {
    const { audio, capture } = setup([]);
    capture.listen("phone");
    capture.listen("laptop-mic");
    capture.close();
    expect(audio.handlers.size).toBe(0);
  });

  it("asks the user to run setup when the speech detector model is missing", async () => {
    const modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
    try {
      const config = parseVoiceConfig({}, { env: {}, modelsDir });
      const { audio } = setup([]);
      await expect(
        createCommandCapture(config, {
          audioSource: audio.source,
          wakeWord: fakeWakeWord().wakeWord,
          speechToText: { transcribe: async () => "" },
          publish: () => {},
        }),
      ).rejects.toThrow("The speech-detector model is not installed");
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
  });
});

describe("withoutWakePhrase", () => {
  it.each([
    ["Hey Varys, create a GitHub issue.", "create a GitHub issue."],
    [
      "Hey Veries, create a GitHub issue about the login bug.",
      "create a GitHub issue about the login bug.",
    ],
    ["hey varis what's on my calendar", "what's on my calendar"],
    ["Varys, play some music.", "play some music."],
    ["Okay, thanks. Hey Varys, open my email.", "open my email."],
    ["Hey Very's, create a GitHub issue.", "create a GitHub issue."],
    ["Pay varies.", ""],
    ["Hey Varys.", ""],
    ["Hey.", ""],
    ["Create an issue about various bugs.", "Create an issue about various bugs."],
    ["What time is it?", "What time is it?"],
  ])("%s", (input, expected) => {
    expect(withoutWakePhrase(input)).toBe(expected);
  });
});
