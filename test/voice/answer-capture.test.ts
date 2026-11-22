import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioSource } from "../../src/core/providers.js";
import { createAnswerCapture, createAnswerCaptureWith } from "../../src/voice/answer-capture.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import type { SpeechDetector, SpeechSegment } from "../../src/voice/speech-detector.js";

const chunkSize = 1600;
const quiet = () => new Int16Array(chunkSize);
const loud = () => new Int16Array(chunkSize).fill(16000);

/** Speech is any loud 100 ms block; one quiet block ends a segment. */
function fakeDetector(): SpeechDetector {
  let current: number[] = [];
  let speaking = false;
  const end = (): SpeechSegment => {
    speaking = false;
    const segment = { start: 0, samples: Float32Array.from(current) };
    current = [];
    return segment;
  };
  return {
    get speaking() {
      return speaking;
    },
    accept(samples) {
      const segments: SpeechSegment[] = [];
      if (samples.some((sample) => Math.abs(sample) > 0.1)) {
        speaking = true;
        current.push(...samples);
      } else if (speaking) {
        segments.push(end());
      }
      return segments;
    },
    flush() {
      return speaking ? [end()] : [];
    },
  };
}

function setup(options: { speaking?: boolean; replies?: Array<string | Error> } = {}) {
  let clock = 0;
  let speaking = options.speaking === true;
  const speakingHandlers = new Set<(deviceId: string, speaking: boolean) => void>();
  const handlers = new Map<string, (audio: Int16Array) => void>();
  const audioSource: AudioSource = {
    onAudio(deviceId, handler) {
      handlers.set(deviceId, handler);
      return () => handlers.delete(deviceId);
    },
  };
  const heard: number[] = [];
  const replies = [...(options.replies ?? [])];
  const capture = createAnswerCaptureWith({
    audioSource,
    speechToText: {
      async transcribe(pcm) {
        heard.push(pcm.length);
        const reply = replies.shift() ?? " Yes, go ahead. ";
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
    speaking: {
      isSpeaking: () => speaking,
      onSpeaking: (handler) => {
        speakingHandlers.add(handler);
        return () => speakingHandlers.delete(handler);
      },
    },
    settings: { maxCommandMs: 2000, pauseMs: 800 },
    createDetector: fakeDetector,
    now: () => clock,
  });
  const emit = (deviceId: string, ...chunks: Int16Array[]) => {
    for (const chunk of chunks) handlers.get(deviceId)?.(chunk);
  };
  return {
    capture,
    listen: capture.listen,
    emit,
    handlers,
    heard,
    tick: (ms: number) => {
      clock += ms;
    },
    /** Varys starts or stops speaking on the device. */
    speak: (deviceId: string, now: boolean) => {
      speaking = now;
      for (const handler of speakingHandlers) handler(deviceId, now);
    },
  };
}

describe("answer capture", () => {
  it("transcribes the next thing said on the device, without a wake word", async () => {
    const { listen, emit, handlers, heard, tick } = setup();
    const answer = listen("phone", 5000);
    tick(1000);
    emit("laptop", loud(), quiet());
    emit("phone", loud(), loud(), quiet());
    expect(await answer).toBe("Yes, go ahead.");
    expect(heard).toEqual([chunkSize * 2]);
    expect(handlers.has("phone")).toBe(false);
  });

  it("hears a yes said to Varys's name at once, not when the question times out", async () => {
    const { listen, emit, tick } = setup({ replies: ["Yes, Varys."] });
    const answer = listen("phone", 5000);
    tick(1000);
    emit("phone", loud(), loud(), quiet());
    expect(await answer).toBe("Yes.");
  });

  it("ignores the echo of the question right after it played", async () => {
    const { listen, emit, heard, tick, speak } = setup();
    speak("phone", true);
    speak("phone", false);
    const answer = listen("phone", 50);
    emit("phone", loud(), quiet());
    expect(await answer).toBe("");
    expect(heard).toEqual([]);
    tick(0);
  });

  it("ignores the echo when Varys stops speaking while it listens", async () => {
    const { listen, emit, heard, tick, speak } = setup({ speaking: true });
    const answer = listen("phone", 50);
    tick(5000);
    emit("phone", loud(), loud());
    speak("phone", false);
    tick(100);
    emit("phone", loud(), quiet());
    expect(await answer).toBe("");
    expect(heard).toEqual([]);
  });

  it("hears an answer said at once when nothing was playing", async () => {
    const { listen, emit, tick } = setup();
    const answer = listen("phone", 50);
    tick(100);
    emit("phone", loud(), loud(), quiet());
    expect(await answer).toBe("Yes, go ahead.");
  });

  it("ignores audio while Varys is speaking on the device", async () => {
    const { listen, emit, heard, tick } = setup({ speaking: true });
    const answer = listen("phone", 50);
    tick(1000);
    emit("phone", loud(), quiet());
    expect(await answer).toBe("");
    expect(heard).toEqual([]);
  });

  it("keeps an answer still being spoken when time runs out", async () => {
    const { listen, emit, tick } = setup();
    const answer = listen("phone", 50);
    tick(1000);
    emit("phone", loud());
    expect(await answer).toBe("Yes, go ahead.");
  });

  it("stops when the signal aborts", async () => {
    const { listen, handlers } = setup();
    const controller = new AbortController();
    const answer = listen("phone", 5000, controller.signal);
    controller.abort();
    expect(await answer).toBe("");
    expect(handlers.has("phone")).toBe(false);
  });

  it("keeps listening through a long silence, and past noise that transcribes to nothing", async () => {
    const { listen, emit, heard, tick } = setup({ replies: ["  "] });
    const answer = listen("phone", 5000);
    tick(1000);
    // Longer than maxCommandMs of silence must not cut the window short.
    for (let i = 0; i < 30; i++) emit("phone", quiet());
    emit("phone", loud(), quiet());
    await Promise.resolve();
    emit("phone", loud(), loud(), quiet());
    expect(await answer).toBe("Yes, go ahead.");
    expect(heard).toEqual([chunkSize, chunkSize * 2]);
  });

  it("hears nothing more once the signal aborts during a transcription", async () => {
    const { listen, emit, heard, tick } = setup({ replies: ["I…", "and the other one."] });
    const controller = new AbortController();
    const answer = listen("phone", 5000, controller.signal);
    tick(1000);
    emit("phone", loud(), quiet());
    // Said while the first words are still being transcribed, then the question is called off.
    emit("phone", loud(), loud(), quiet());
    controller.abort();
    expect(await answer).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual([chunkSize]);
  });

  it("keeps speech from a listen given up meanwhile out of the next one", async () => {
    const { listen, emit, heard, tick } = setup({ replies: ["Yes.", "No."] });
    const controller = new AbortController();
    const first = listen("phone", 5000, controller.signal);
    tick(1000);
    emit("phone", loud(), quiet());
    emit("phone", loud(), loud(), quiet());
    controller.abort();
    expect(await first).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await listen("phone", 50)).toBe("");
    expect(heard).toEqual([chunkSize]);
  });

  it("gives up with nothing when transcription fails", async () => {
    const { listen, emit, tick } = setup({ replies: [new Error("offline")] });
    const answer = listen("phone", 5000);
    tick(1000);
    emit("phone", loud(), quiet());
    expect(await answer).toBe("");
  });

  it("reports which devices are waiting for an answer", async () => {
    const { capture, emit, tick } = setup();
    const answer = capture.listen("phone", 5000);
    expect(capture.isListening("phone")).toBe(true);
    expect(capture.isListening("laptop")).toBe(false);
    tick(1000);
    emit("phone", loud(), quiet());
    await answer;
    expect(capture.isListening("phone")).toBe(false);
  });

  it("keeps an answer that starts while noise is still being transcribed", async () => {
    const { listen, emit, heard, tick } = setup({ replies: [""] });
    const answer = listen("phone", 5000);
    tick(1000);
    emit("phone", loud(), quiet());
    // Still transcribing the noise.
    emit("phone", loud(), loud(), loud(), quiet());
    expect(await answer).toBe("Yes, go ahead.");
    expect(heard).toEqual([chunkSize, chunkSize * 3]);
  });

  it("gives what the user went on to say meanwhile to the next listen, as the local voice asks", async () => {
    const { listen, emit, heard, tick } = setup({
      replies: ["Open the report.", "and send it to Sam."],
    });
    const first = listen("phone", 5000);
    tick(1000);
    emit("phone", loud(), quiet());
    // Said while the first part is still being transcribed.
    emit("phone", loud(), loud(), quiet());
    expect(await first).toBe("Open the report.");
    expect(await listen("phone", 50)).toBe("and send it to Sam.");
    expect(heard).toEqual([chunkSize, chunkSize * 2]);
  });

  it("keeps speech left over from an answer out of a question asked later", async () => {
    const { listen, emit, heard, tick } = setup({ replies: ["Yes.", "No."] });
    const first = listen("phone", 5000);
    tick(1000);
    emit("phone", loud(), quiet());
    emit("phone", loud(), loud(), quiet());
    expect(await first).toBe("Yes.");
    tick(30_000);
    expect(await listen("phone", 50)).toBe("");
    expect(heard).toEqual([chunkSize]);
  });

  it("drops a wake phrase in front of the answer, but keeps a plain okay", async () => {
    const first = setup({ replies: ["Hey Varys, yes please."] });
    const answer = first.listen("phone", 5000);
    first.tick(1000);
    first.emit("phone", loud(), quiet());
    expect(await answer).toBe("yes please.");

    const second = setup({ replies: ["Okay."] });
    const okay = second.listen("phone", 5000);
    second.tick(1000);
    second.emit("phone", loud(), quiet());
    expect(await okay).toBe("Okay.");
  });

  it("keeps an answer that opens with a greeting and a word starting with V", async () => {
    const { listen, emit, tick } = setup({ replies: ["Okay, very good."] });
    const answer = listen("phone", 5000);
    tick(1000);
    emit("phone", loud(), quiet());
    expect(await answer).toBe("Okay, very good.");
  });

  describe("an answer that stops mid-thought", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits for the rest after a pause to think", async () => {
      vi.useFakeTimers();
      const { listen, emit, tick } = setup({ replies: ["I", "work on Varys."] });
      let answer: string | undefined;
      void listen("phone", 30_000).then((text) => {
        answer = text;
      });
      tick(1000);
      emit("phone", loud(), quiet());
      await vi.advanceTimersByTimeAsync(1000);
      expect(answer).toBeUndefined();
      emit("phone", loud(), loud(), quiet());
      await vi.advanceTimersByTimeAsync(0);
      expect(answer).toBe("I work on Varys.");
    });

    it("is the answer once the user stays quiet after it", async () => {
      vi.useFakeTimers();
      const { listen, emit, tick } = setup({ replies: ["Mostly in the evening"] });
      let answer: string | undefined;
      void listen("phone", 30_000).then((text) => {
        answer = text;
      });
      tick(1000);
      emit("phone", loud(), quiet());
      // With the detector's own 0.8 s pause, that is 2.5 s of quiet.
      await vi.advanceTimersByTimeAsync(1699);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toBe("Mostly in the evening");
    });

    it("hears out speech that is still going on when the wait is over", async () => {
      vi.useFakeTimers();
      const { listen, emit, tick } = setup({ replies: ["I", "think so."] });
      let answer: string | undefined;
      void listen("phone", 30_000).then((text) => {
        answer = text;
      });
      tick(1000);
      emit("phone", loud(), quiet());
      await vi.advanceTimersByTimeAsync(0);
      emit("phone", loud());
      await vi.advanceTimersByTimeAsync(5000);
      expect(answer).toBeUndefined();
      emit("phone", quiet());
      await vi.advanceTimersByTimeAsync(0);
      expect(answer).toBe("I think so.");
    });

    it("keeps what was said when time runs out", async () => {
      vi.useFakeTimers();
      const { listen, emit, tick } = setup({ replies: ["I", "  "] });
      let answer: string | undefined;
      void listen("phone", 1500).then((text) => {
        answer = text;
      });
      tick(1000);
      emit("phone", loud(), quiet());
      await vi.advanceTimersByTimeAsync(0);
      emit("phone", loud());
      await vi.advanceTimersByTimeAsync(1500);
      expect(answer).toBe("I");
    });
  });

  it("asks the user to run setup when the speech detector model is missing", async () => {
    const modelsDir = await mkdtemp(join(tmpdir(), "varys-models-"));
    try {
      const config = parseVoiceConfig({}, { env: {}, modelsDir });
      await expect(
        createAnswerCapture(config, {
          audioSource: { onAudio: () => () => {} },
          speechToText: { transcribe: async () => "" },
        }),
      ).rejects.toThrow("The speech-detector model is not installed");
    } finally {
      await rm(modelsDir, { recursive: true, force: true });
    }
  });
});
