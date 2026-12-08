import { describe, expect, it } from "vitest";
import { createMacSoundRemover } from "../../src/sensors/mac-sound.js";

const RATE = 48_000;

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Something like music: chords that change every few hundred ms, some with a drum hit. */
function music(seconds: number, seed = 1): Float64Array {
  const rand = random(seed);
  const out = new Float64Array(seconds * RATE);
  let at = 0;
  while (at < out.length) {
    const length = Math.round((0.15 + rand() * 0.35) * RATE);
    const notes = [0, 1, 2].map(() => 110 * 2 ** (Math.floor(rand() * 36) / 12));
    const drum = rand() < 0.5;
    for (let i = 0; i < length && at + i < out.length; i++) {
      const t = i / RATE;
      let value = 0;
      for (const note of notes) {
        for (let harmonic = 1; harmonic <= 4; harmonic++) {
          value += Math.sin(2 * Math.PI * note * harmonic * t) / harmonic;
        }
      }
      value *= 0.1 * Math.exp(-t * 3);
      if (drum && t < 0.05) value += (rand() * 2 - 1) * 0.3 * Math.exp(-t * 60);
      out[at + i] = value;
    }
    at += length;
  }
  return out;
}

/** Something like a voice: a buzz at a moving pitch, shaped into syllables, with pauses. */
function voice(seconds: number, seed = 2): Float64Array {
  const rand = random(seed);
  const out = new Float64Array(seconds * RATE);
  let at = 0;
  let phase = 0;
  while (at < out.length) {
    const syllable = Math.round((0.12 + rand() * 0.2) * RATE);
    const pause = Math.round((rand() < 0.2 ? 0.4 : 0.05 + rand() * 0.1) * RATE);
    const pitch = 100 + rand() * 80;
    const formants = [300 + rand() * 500, 900 + rand() * 1400];
    for (let i = 0; i < syllable && at + i < out.length; i++) {
      const f0 = pitch * (1 + 0.1 * Math.sin((2 * Math.PI * 3 * i) / RATE));
      phase += (2 * Math.PI * f0) / RATE;
      let value = 0;
      for (let harmonic = 1; harmonic * f0 < 4000; harmonic++) {
        const frequency = harmonic * f0;
        let weight = 0;
        for (const formant of formants) weight += 1 / (1 + ((frequency - formant) / 150) ** 2);
        value += Math.sin(harmonic * phase) * weight;
      }
      out[at + i] = 0.05 * value * Math.sin((Math.PI * i) / syllable);
    }
    at += syllable + pause;
  }
  return out;
}

function noise(length: number, seed = 3): Float64Array {
  const rand = random(seed);
  const out = new Float64Array(length);
  for (let i = 0; i < length; i++) out[i] = rand() * 2 - 1;
  return out;
}

/** What a microphone hears of `sound` from a speaker: late, with a few reflections. */
function room(sound: Float64Array, delayMs: number, seed = 4): Float64Array {
  const rand = random(seed);
  const reflections: [number, number][] = [
    [0, 1],
    [1.3, 0.5],
    [2.9, -0.35],
    [4.4, 0.25],
  ];
  for (let k = 0; k < 16; k++) {
    reflections.push([6 + k * 4 + rand() * 3, (rand() - 0.5) * 0.3 * Math.exp(-k / 6)]);
  }
  const out = new Float64Array(sound.length);
  for (const [ms, gain] of reflections) {
    const lag = Math.round(((delayMs + ms) * RATE) / 1000);
    for (let i = lag; i < out.length; i++) out[i] = (out[i] ?? 0) + gain * (sound[i - lag] ?? 0);
  }
  return out;
}

function power(samples: ArrayLike<number>, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += (samples[i] ?? 0) ** 2;
  return sum / Math.max(1, to - from);
}

const db = (value: number) => 10 * Math.log10(value + 1e-30);

/** Scaled to `level` dB below full scale. */
function at(level: number, samples: Float64Array): Float64Array {
  const gain = 10 ** (level / 20) / Math.sqrt(power(samples) || 1);
  return samples.map((value) => value * gain);
}

function pcm(...parts: Float64Array[]): Int16Array {
  const out = new Int16Array(parts[0]?.length ?? 0);
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (const part of parts) sum += part[i] ?? 0;
    out[i] = Math.max(-32_768, Math.min(32_767, Math.round(sum * 32_768)));
  }
  return out;
}

/** Runs it over the audio in pieces of uneven sizes, as the helper sends them. */
function runRemover(heard: Int16Array, played: Int16Array) {
  const remover = createMacSoundRemover();
  const pieces: Int16Array[] = [];
  const sizes = [512, 480, 333, 1024, 7];
  for (let at = 0, turn = 0; at < heard.length; turn++) {
    const size = sizes[turn % sizes.length] ?? 512;
    pieces.push(remover.remove(heard.subarray(at, at + size), played.subarray(at, at + size)));
    at += size;
  }
  const out = new Int16Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.length;
  }
  return { out, remover };
}

describe("taking the Mac's own sound out of what its microphone hears", () => {
  it("hands the audio straight back while the Mac plays nothing", () => {
    const remover = createMacSoundRemover();
    const heard = pcm(at(-30, voice(1)));
    const out = remover.remove(heard, new Int16Array(heard.length));
    expect(out).toBe(heard);
    expect(remover.delayMs()).toBeUndefined();
  });

  it("holds back 10 ms once the Mac plays, without losing or repeating a sample", () => {
    const seconds = 3;
    const heard = pcm(at(-30, voice(seconds)), at(-60, noise(seconds * RATE)));
    // The Mac starts playing a second in; the microphone doesn't hear it, as with headphones.
    const played = pcm(at(-20, music(seconds)).map((value, i) => (i < RATE ? 0 : value)));
    const { out } = runRemover(heard, played);
    expect(out.length).toBe(heard.length - 480);
    let worst = 0;
    for (let i = 0; i < out.length; i++)
      worst = Math.max(worst, Math.abs((out[i] ?? 0) - (heard[i] ?? 0)));
    expect(worst).toBeLessThanOrEqual(1);
  });

  it("takes music the microphone hears from the Mac's speakers out", () => {
    const seconds = 8;
    const song = at(-20, music(seconds));
    const echo = at(-30, room(song, 40));
    const heard = pcm(echo, at(-65, noise(seconds * RATE)));
    const { out, remover } = runRemover(heard, pcm(song));
    expect(remover.delayMs()).toBeGreaterThanOrEqual(30);
    expect(remover.delayMs()).toBeLessThanOrEqual(60);
    // Once it has learned the room, the music is at least 20 dB quieter.
    const from = 4 * RATE;
    const quieter = db(power(heard, from, out.length)) - db(power(out, from));
    expect(quieter).toBeGreaterThan(20);
    expect(remover.takeReport().quieterDb).toBeGreaterThan(10);
  });

  it("keeps the user's voice while music plays", () => {
    const seconds = 10;
    const song = at(-20, music(seconds, 5));
    const echo = at(-30, room(song, 40));
    const speech = at(-26, voice(seconds, 6)).map((value, i) => (i < 4 * RATE ? 0 : value));
    const heard = pcm(echo, speech, at(-65, noise(seconds * RATE)));
    const { out } = runRemover(heard, pcm(song));
    // In the pauses between words, the music is gone; where the voice is clearly louder than
    // the music, it stays about as loud as it was.
    let pauseIn = 0;
    let pauseOut = 0;
    let voiceIn = 0;
    let voiceOut = 0;
    const frame = 960;
    for (let start = 5 * RATE; start + frame <= out.length; start += frame) {
      const spoken = power(speech, start, start + frame);
      const played = power(echo, start, start + frame);
      if (spoken === 0) {
        pauseIn += power(heard, start, start + frame);
        pauseOut += power(out, start, start + frame);
      } else if (db(spoken) > db(played) + 6) {
        voiceIn += spoken;
        voiceOut += power(out, start, start + frame) / 32_768 ** 2;
      }
    }
    expect(db(pauseIn) - db(pauseOut)).toBeGreaterThan(18);
    expect(db(voiceIn) - db(voiceOut)).toBeLessThan(3);
  });

  it("leaves the microphone alone when it doesn't hear the Mac, as with headphones on", () => {
    const seconds = 6;
    const heard = pcm(at(-26, voice(seconds)), at(-60, noise(seconds * RATE)));
    const { out, remover } = runRemover(heard, pcm(at(-20, music(seconds))));
    expect(remover.delayMs()).toBeUndefined();
    let worst = 0;
    for (let i = 0; i < out.length; i++)
      worst = Math.max(worst, Math.abs((out[i] ?? 0) - (heard[i] ?? 0)));
    expect(worst).toBeLessThanOrEqual(1);
  });

  it("follows when the Mac's sound starts reaching the microphone later", () => {
    const seconds = 14;
    const song = at(-20, music(seconds, 8));
    const early = room(song, 40);
    const late = room(song, 120);
    const echo = at(
      -30,
      early.map((value, i) => (i < 6 * RATE ? value : (late[i] ?? 0))),
    );
    const { remover } = runRemover(pcm(echo, at(-65, noise(seconds * RATE))), pcm(song));
    expect(remover.delayMs()).toBeGreaterThanOrEqual(110);
    expect(remover.delayMs()).toBeLessThanOrEqual(140);
  });
});
