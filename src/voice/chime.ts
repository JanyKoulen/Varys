import type { AudioChunk } from "../core/providers.js";

const sampleRate = 24_000;

/** A short, soft rising two-note chime: Varys heard its name and is listening. */
export function wakeChime(): AudioChunk {
  const notes = [660, 880];
  const noteSamples = Math.round(sampleRate * 0.07);
  const fadeSamples = Math.round(sampleRate * 0.01);
  const samples = new Int16Array(notes.length * noteSamples);
  notes.forEach((frequency, note) => {
    for (let i = 0; i < noteSamples; i++) {
      const fade = Math.min(1, i / fadeSamples, (noteSamples - 1 - i) / fadeSamples);
      const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.2 * fade;
      samples[note * noteSamples + i] = Math.round(value * 0x7fff);
    }
  });
  return { sampleRate, channels: 1, samples };
}

/** A softer falling two-note tone: the conversation closed and Varys stopped listening. */
export function closingTone(): AudioChunk {
  const notes = [880, 587];
  const noteSamples = Math.round(sampleRate * 0.09);
  const fadeSamples = Math.round(sampleRate * 0.015);
  const samples = new Int16Array(notes.length * noteSamples);
  notes.forEach((frequency, note) => {
    for (let i = 0; i < noteSamples; i++) {
      const fade = Math.min(1, i / fadeSamples, (noteSamples - 1 - i) / fadeSamples);
      const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.12 * fade;
      samples[note * noteSamples + i] = Math.round(value * 0x7fff);
    }
  });
  return { sampleRate, channels: 1, samples };
}

/** Soft notes one after another, each with a short fade in and out, and silence between them. */
function notes(
  frequencies: readonly number[],
  seconds: number,
  gapSeconds: number,
  volume: number,
): AudioChunk {
  const noteSamples = Math.round(sampleRate * seconds);
  const gapSamples = Math.round(sampleRate * gapSeconds);
  const fadeSamples = Math.round(sampleRate * Math.min(0.015, seconds / 4));
  const step = noteSamples + gapSamples;
  const samples = new Int16Array(frequencies.length * step - gapSamples);
  frequencies.forEach((frequency, note) => {
    for (let i = 0; i < noteSamples; i++) {
      const fade = Math.min(1, i / fadeSamples, (noteSamples - 1 - i) / fadeSamples);
      const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * volume * fade;
      samples[note * step + i] = Math.round(value * 0x7fff);
    }
  });
  return { sampleRate, channels: 1, samples };
}

/** One short, soft note: Varys heard the request and is on it. Said instead of "On it.". */
export function heardTone(): AudioChunk {
  return notes([784], 0.08, 0, 0.12);
}

/** Two quiet low ticks: the work is taking a while. Said instead of "Working on it.". */
export function workingTone(): AudioChunk {
  return notes([440, 440], 0.05, 0.12, 0.08);
}
