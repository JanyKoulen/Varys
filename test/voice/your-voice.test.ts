import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { speakerModel } from "../../src/voice/model-catalog.js";
import {
  createYourVoice,
  type Embedder,
  loadVoiceSamples,
  voiceProgress,
  voiceThreshold,
} from "../../src/voice/your-voice.js";

// Each fake speaker fills its audio with its own sample value; the fake model turns that into
// a direction, so the same speaker always points the same way and others point elsewhere.
const voices: Record<number, number[]> = {
  100: [1, 0, 0],
  200: [0, 1, 0],
  300: [0.9, 0.3, 0],
};
const embedder: Embedder = {
  embed: (samples) => {
    const value = Math.round((samples[0] ?? 0) * 0x8000);
    return Float32Array.from(voices[value] ?? [0, 0, 1]);
  },
};

/** `ms` of speech by a speaker. */
const said = (speaker: number, ms: number) => [new Int16Array(16 * ms).fill(speaker)];

describe("your voice", () => {
  let dir: string;
  let file: string;
  const saved: string[] = [];
  const save = async (_: string, text: string) => {
    saved.push(text);
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-voice-"));
    file = join(dir, "your-voice.json");
    saved.length = 0;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("learns nothing and tells nothing without the speaker model", () => {
    const voice = createYourVoice({ file, save });
    expect(voice.learn(said(100, 2000))).toContain("isn't loaded");
    expect(voice.ready()).toBe(false);
    expect(voice.score(said(100, 2000))).toBe(0);
  });

  it("is ready after three times, and then scores voices by how alike they are", async () => {
    const voice = createYourVoice({ file, save, embedder });
    expect(voice.learn(said(100, 2000))).toBe("learning your voice (1 of 3 samples)");
    voice.learn(said(100, 2000));
    expect(voice.ready()).toBe(false);
    expect(voice.learn(said(100, 2000))).toMatch(/^learned your voice:/);
    expect(voice.ready()).toBe(true);
    expect(voice.score(said(100, 1000))).toBeCloseTo(1);
    expect(voice.score(said(200, 1000))).toBeLessThan(voiceThreshold);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(saved).toHaveLength(3);
  });

  it("says in the trace when it can't keep what it learned, and goes on learning", async () => {
    const traced: string[] = [];
    const voice = createYourVoice({
      file,
      embedder,
      save: async () => {
        throw new Error("disk full");
      },
      trace: (line) => traced.push(line),
    });
    voice.learn(said(100, 2000));
    voice.learn(said(100, 2000));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(voice.samples()).toBe(2);
    expect(traced).toEqual([
      "could not keep what Varys learned of your voice: disk full",
      "could not keep what Varys learned of your voice: disk full",
    ]);
  });

  it("keeps short bits like 'Hey Varys' until there is enough to learn from", () => {
    const voice = createYourVoice({ file, save, embedder });
    expect(voice.learn(said(100, 800))).toContain("kept that bit");
    expect(voice.samples()).toBe(0);
    voice.learn(said(100, 800));
    expect(voice.samples()).toBe(1);
  });

  it("once it knows the voice, doesn't learn from someone else's", () => {
    const voice = createYourVoice({ file, save, embedder });
    for (let i = 0; i < 3; i++) voice.learn(said(100, 2000));
    expect(voice.learn(said(200, 2000))).toContain("it sounded like someone else");
    expect(voice.samples()).toBe(3);
    // A slightly different take of the same voice is learned.
    expect(voice.learn(said(300, 2000))).toContain("learned more of your voice");
  });

  it("drops the odd one out while it learns, e.g. a TV that slipped in", () => {
    const voice = createYourVoice({ file, save, embedder });
    voice.learn(said(100, 2000));
    voice.learn(said(200, 2000));
    voice.learn(said(100, 2000));
    expect(voice.samples()).toBe(2);
    expect(voice.ready()).toBe(false);
    voice.learn(said(100, 2000));
    expect(voice.ready()).toBe(true);
    expect(voice.score(said(100, 1000))).toBeCloseTo(1);
  });

  it("keeps what it learned in a file, and reads it back next time", async () => {
    const voice = createYourVoice({ file, embedder });
    for (let i = 0; i < 3; i++) voice.learn(said(100, 2000));
    // Written in the background, once per sample: wait for the last write, however busy the
    // computer is.
    const stored = await vi.waitFor(async () => {
      const text = JSON.parse(await readFile(file, "utf8"));
      expect(text.samples).toHaveLength(3);
      return text;
    });
    expect(stored.model).toBe("voice-recognition");
    expect(JSON.stringify(stored)).not.toContain("audio");

    const again = createYourVoice({ file, embedder, samples: await loadVoiceSamples(file) });
    expect(again.ready()).toBe(true);
    expect(again.score(said(100, 1000))).toBeCloseTo(1);
  });

  describe("a lesson", () => {
    it("learns the voice from three sentences, in place of what it learned before", async () => {
      // Learned by chance from a TV: the user's own voice didn't count after that.
      const voice = createYourVoice({ file, save, embedder });
      for (let i = 0; i < 3; i++) voice.learn(said(200, 2000));
      expect(voice.score(said(100, 1000))).toBeLessThan(voiceThreshold);

      const lesson = voice.lesson();
      expect(lesson.progress()).toEqual({ samples: 0, needed: 3, done: false });
      expect(lesson.hear(said(100, 2000))).toBe("Heard 1 of 3.");
      expect(lesson.hear(said(300, 2000))).toBe("Heard 2 of 3.");
      // Nothing changes until the lesson is done and kept.
      expect(lesson.keep()).toBe(false);
      expect(voice.score(said(200, 1000))).toBeCloseTo(1);
      expect(lesson.hear(said(100, 2500))).toBe("Heard 3 of 3.");
      expect(lesson.progress()).toEqual({ samples: 3, needed: 3, done: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      saved.length = 0;
      expect(lesson.keep()).toBe(true);

      expect(voice.samples()).toBe(3);
      expect(voice.score(said(100, 1000))).toBeGreaterThan(voiceThreshold);
      expect(voice.score(said(200, 1000))).toBeLessThan(voiceThreshold);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(saved).toHaveLength(1);
    });

    it("joins short bits and cuts long talking into several samples", () => {
      const voice = createYourVoice({ file, save, embedder });
      const lesson = voice.lesson();
      expect(lesson.hear(said(100, 900))).toBe("That was short; say a little more.");
      expect(lesson.progress().samples).toBe(0);
      expect(lesson.hear(said(100, 900))).toBe("Heard 1 of 3.");
      // Six seconds without a pause: two samples of three seconds.
      expect(lesson.hear(said(100, 6000))).toBe("Heard 3 of 3.");
      expect(lesson.progress().done).toBe(true);
    });

    it("doesn't count a voice unlike the others, e.g. a TV that spoke up", () => {
      const lesson = createYourVoice({ file, save, embedder }).lesson();
      lesson.hear(said(100, 2000));
      lesson.hear(said(100, 2000));
      expect(lesson.hear(said(200, 2000))).toBe(
        "One of those didn't sound like the others, so it didn't count.",
      );
      expect(lesson.progress()).toEqual({ samples: 2, needed: 3, done: false });
    });

    it("learns nothing without the speaker model", () => {
      const voice = createYourVoice({ file, save });
      expect(voice.loaded()).toBe(false);
      expect(voice.lesson().hear(said(100, 2000))).toContain("isn't loaded");
      voice.use(embedder);
      expect(voice.loaded()).toBe(true);
    });

    it("tells how far it got from the file, for the doctor", async () => {
      expect(await voiceProgress(file)).toEqual({ samples: 0, needed: 3, ready: false });
      const voice = createYourVoice({ file, embedder });
      const lesson = voice.lesson();
      for (let i = 0; i < 3; i++) lesson.hear(said(100, 2000));
      lesson.keep();
      await vi.waitFor(async () =>
        expect(await voiceProgress(file)).toEqual({ samples: 3, needed: 3, ready: true }),
      );
    });
  });

  it("starts over when the file is missing, broken or from another model", async () => {
    expect(await loadVoiceSamples(file)).toEqual([]);
    await writeFile(file, "{not json");
    expect(await loadVoiceSamples(file)).toEqual([]);
    await writeFile(file, JSON.stringify({ model: "other", samples: [{ embedding: [1], ms: 1 }] }));
    expect(await loadVoiceSamples(file)).toEqual([]);
    await writeFile(file, "null");
    expect(await loadVoiceSamples(file)).toEqual([]);
  });

  it("keeps the samples that fit, including ones from before they said when", async () => {
    const samples = [
      { embedding: [1, 0], ms: 900, at: "2026-11-01T10:00:00.000Z" },
      { embedding: [0, 1], ms: 800 },
      { embedding: ["x"], ms: 700 },
      null,
    ];
    await writeFile(file, JSON.stringify({ model: speakerModel.id, samples }));
    expect(await loadVoiceSamples(file)).toEqual(samples.slice(0, 2));
  });
});
