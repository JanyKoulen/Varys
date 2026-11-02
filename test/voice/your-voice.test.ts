import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createYourVoice,
  type Embedder,
  loadVoiceSamples,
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
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stored = JSON.parse(await readFile(file, "utf8"));
    expect(stored.model).toBe("voice-recognition");
    expect(JSON.stringify(stored)).not.toContain("audio");

    const again = createYourVoice({ file, embedder, samples: await loadVoiceSamples(file) });
    expect(again.ready()).toBe(true);
    expect(again.score(said(100, 1000))).toBeCloseTo(1);
  });

  it("starts over when the file is missing, broken or from another model", async () => {
    expect(await loadVoiceSamples(file)).toEqual([]);
    await writeFile(file, "{not json");
    expect(await loadVoiceSamples(file)).toEqual([]);
    await writeFile(file, JSON.stringify({ model: "other", samples: [{ embedding: [1], ms: 1 }] }));
    expect(await loadVoiceSamples(file)).toEqual([]);
  });
});
