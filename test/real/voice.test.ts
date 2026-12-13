import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { SpeechToText, TextToSpeech } from "../../src/core/providers.js";
import { pcm16ToFloat } from "../../src/voice/audio.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { createNearbyWords } from "../../src/voice/nearby-words.js";
import { name } from "../../src/voice/phrases.js";
import { loadSoundTagger } from "../../src/voice/sounds.js";
import { loadSpeechDetectors } from "../../src/voice/speech-detector.js";
import { createSpeechToText } from "../../src/voice/speech-to-text/index.js";
import { createTextToSpeech } from "../../src/voice/text-to-speech/index.js";
import { createWakeWord } from "../../src/voice/wake-word.js";
import { openYourVoice } from "../../src/voice/your-voice.js";
import { type Clip, makeClips, pieces, speak, voices, words } from "./clips.js";

// Varys's own voice code on the real models, fed what Kokoro says in four voices. The unit
// tests fake every model, so they pass whatever a model or its library does; these catch a
// model or library update that changes what Varys hears or says. The bars sit a little below
// what the models do today (in the summary printed at the end), so a real drop fails and
// ordinary wobble doesn't.

const modelsDir = inject("modelsDir");
const config = parseVoiceConfig(
  { voice: { textToSpeech: { provider: "kokoro" }, speechToText: { provider: "parakeet" } } },
  { env: {}, modelsDir },
);
const saysName = new RegExp(`(?<![a-z])${name}(?![a-z])`, "i");
const summary: string[] = [];

let tts: TextToSpeech;
let stt: SpeechToText;
let clips: Clip[];
/** What Parakeet wrote for each clip, in the same order. */
let heard: string[];

beforeAll(async () => {
  tts = createTextToSpeech(config);
  stt = createSpeechToText(config);
  clips = await makeClips(tts);
  heard = [];
  for (const clip of clips) heard.push(await stt.transcribe(clip.audio));
});

afterAll(() => {
  console.log(
    `\nWhat the real models did today:\n${summary.map((line) => `  ${line}`).join("\n")}`,
  );
});

const withName = () => clips.filter((clip) => clip.kind !== "none");
const withoutName = () => clips.filter((clip) => clip.kind === "none");
const share = (count: number, of: number) => `${count} of ${of}`;

describe("Kokoro", () => {
  it("says Varys's name in every voice", async () => {
    for (const voice of voices) {
      const { seconds } = await speak(tts, "Varys", voice);
      // The name alone is about half a second; a word Kokoro can't say comes out as nothing.
      expect(seconds, voice).toBeGreaterThan(0.3);
    }
  });

  it("says every word, as Parakeet hears it back", () => {
    /** Each word that didn't come back, with the voices it was missed in. */
    const missed = new Map<string, string[]>();
    let total = 0;
    let lost = 0;
    clips.forEach((clip, index) => {
      const back = new Set(words(heard[index] ?? ""));
      for (const word of words(clip.text)) {
        if (saysName.test(word)) continue;
        total++;
        if (back.has(word)) continue;
        lost++;
        missed.set(word, [...(missed.get(word) ?? []), `${clip.voice}: "${heard[index]}"`]);
      }
    });
    summary.push(`Kokoro to Parakeet: ${share(total - lost, total)} words came back`);
    const report = [...missed].map(([word, where]) => `${word}\n    ${where.join("\n    ")}`);
    // A word lost in most voices is one Kokoro doesn't say; one voice mishearing a word is noise.
    expect(
      [...missed].filter(([, where]) => where.length > voices.length / 2).map(([word]) => word),
      report.join("\n"),
    ).toEqual([]);
    expect(lost / total, report.join("\n")).toBeLessThan(0.04);
  });
});

describe("wake word", () => {
  let wake: Awaited<ReturnType<typeof createWakeWord>>;
  beforeAll(async () => {
    wake = await createWakeWord(config, { cooldownMs: 0 });
  });

  /** Each clip on a device of its own, so nothing heard before it counts. */
  const fires = (clip: Clip) => {
    const device = `${clip.voice}: ${clip.text}`;
    let count = 0;
    const stop = wake.onWake((detection) => {
      if (detection.deviceId === device) count++;
    });
    for (const piece of pieces(clip.audio)) wake.accept(device, piece);
    stop();
    wake.forget(device);
    return count > 0;
  };

  it("wakes when Varys is called", async () => {
    const missed: string[] = [];
    for (const clip of withName()) {
      if (!fires(clip)) missed.push(`${clip.voice}: ${clip.text}`);
    }
    summary.push(
      `wake word: woke on ${share(withName().length - missed.length, withName().length)} clips with the name`,
    );
    expect(missed.length / withName().length, missed.join("\n")).toBeLessThanOrEqual(0.15);
    expect(
      missed.filter((clip) => clip.endsWith("Hey Varys")),
      "a plain Hey Varys",
    ).toEqual([]);
  });

  it("stays asleep when Varys isn't called", async () => {
    const woke: string[] = [];
    for (const clip of withoutName()) {
      if (fires(clip)) woke.push(`${clip.voice}: ${clip.text}`);
    }
    summary.push(`wake word: woke on ${share(woke.length, withoutName().length)} clips without it`);
    expect(woke).toEqual([]);
  });
});

describe("Parakeet", () => {
  it("writes Varys's name where it was said", () => {
    const missed = withName().filter((clip) => !saysName.test(heard[clips.indexOf(clip)] ?? ""));
    summary.push(
      `Parakeet: wrote the name in ${share(withName().length - missed.length, withName().length)} clips`,
    );
    expect(
      missed.length / withName().length,
      missed.map((clip) => `${clip.voice}: "${heard[clips.indexOf(clip)]}"`).join("\n"),
    ).toBeLessThanOrEqual(0.3);
  });

  it("doesn't write the name where it wasn't said", () => {
    const wrong = withoutName()
      .map((clip) => heard[clips.indexOf(clip)] ?? "")
      .filter((text) => saysName.test(text));
    expect(wrong).toEqual([]);
  });

  it("writes nothing for silence", async () => {
    expect(await stt.transcribe(new Int16Array(16_000))).toBe("");
  });
});

describe("nearby words", () => {
  it("hears most words near the computer", async () => {
    const nearby = createNearbyWords({ modelsDir });
    let total = 0;
    let caught = 0;
    for (const clip of clips) {
      const back = new Set(words(await nearby.hear(clip.audio)));
      for (const word of words(clip.text)) {
        if (saysName.test(word)) continue;
        total++;
        if (back.has(word)) caught++;
      }
    }
    summary.push(`nearby words: ${share(caught, total)} words heard`);
    expect(caught / total).toBeGreaterThan(0.85);
  });
});

describe("speech detector", () => {
  it("finds the speech in each clip and nothing in silence", async () => {
    const detectors = await loadSpeechDetectors(modelsDir, config.settings.commandCapture);
    const off: string[] = [];
    for (const clip of [
      ...clips,
      { text: "silence", voice: "", seconds: 0, audio: new Int16Array(32_000) },
    ]) {
      const detector = detectors();
      let seconds = 0;
      for (const piece of pieces(clip.audio, 512)) {
        for (const segment of detector.accept(pcm16ToFloat(piece)))
          seconds += segment.samples.length / 16_000;
      }
      for (const segment of detector.flush()) seconds += segment.samples.length / 16_000;
      // Silero pads each stretch of speech a little and may trim a soft ending.
      if (Math.abs(seconds - clip.seconds) > Math.max(0.6, clip.seconds * 0.4)) {
        off.push(
          `${clip.voice}: ${clip.text} spoke ${clip.seconds.toFixed(2)} s, found ${seconds.toFixed(2)} s`,
        );
      }
    }
    expect(off).toEqual([]);
  });
});

describe("sound tagger", () => {
  it("hears speech as speech and a beep as no speech", async () => {
    const tagger = await loadSoundTagger(modelsDir);
    // Kokoro's voice is tagged "Speech synthesizer" first, so speech is in the top three.
    const top = (samples: Float32Array) =>
      tagger
        .tag(samples)
        .slice(0, 3)
        .map((sound) => sound.name);
    const notSpeech: string[] = [];
    for (const clip of clips.filter((clip) => clip.voice === voices[0])) {
      const tags = top(pcm16ToFloat(clip.audio));
      if (!tags.includes("Speech")) notSpeech.push(`${clip.text}: ${tags.join(", ")}`);
    }
    expect(notSpeech).toEqual([]);
    const beep = Float32Array.from(
      { length: 16_000 },
      (_, i) => 0.3 * Math.sin((2 * Math.PI * 1000 * i) / 16_000),
    );
    expect(top(beep)).not.toContain("Speech");
  });
});

describe("your voice", () => {
  it("learns one voice and tells it from the others", async () => {
    const dir = await mkdtemp(join(tmpdir(), "varys-real-"));
    const voice = await openYourVoice({
      file: join(dir, "your-voice.json"),
      modelsDir,
      trace: () => {},
    });
    const [user, ...others] = voices;
    const said = clips.filter((clip) => clip.voice === user && clip.seconds > 1.6);
    const lesson = voice.lesson();
    for (const clip of said.slice(0, 3)) lesson.hear([clip.audio]);
    expect(lesson.keep()).toBe(true);
    expect(voice.ready()).toBe(true);

    const scores = (from: readonly string[]) =>
      clips
        .filter(
          (clip) =>
            from.includes(clip.voice) && !said.slice(0, 3).includes(clip) && clip.seconds > 1,
        )
        .map((clip) => voice.score([clip.audio]));
    const userScores = scores([user]);
    const otherScores = scores(others);
    const mean = (list: number[]) => list.reduce((sum, value) => sum + value, 0) / list.length;
    summary.push(
      `your voice: the user scored ${mean(userScores).toFixed(2)}, others ${mean(otherScores).toFixed(2)} (threshold ${voice.threshold})`,
    );
    // Kokoro's voices come from one model, so they are more alike than two people: the other
    // voices are only held to scoring well below the user, and below the threshold on average.
    expect(Math.min(...userScores)).toBeGreaterThanOrEqual(voice.threshold);
    expect(Math.max(...otherScores)).toBeLessThan(Math.min(...userScores) - 0.1);
    expect(mean(otherScores)).toBeLessThan(voice.threshold);
  });
});
