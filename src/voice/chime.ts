import type { AudioChunk } from "../core/providers.js";

const sampleRate = 24_000;

/**
 * Soft notes one after another, each with a short fade in and out, and silence between them.
 * The fade is at most 15 ms, and a quarter of a note.
 */
function notes(
  frequencies: readonly number[],
  seconds: number,
  gapSeconds: number,
  volume: number,
  fadeSeconds = Math.min(0.015, seconds / 4),
): AudioChunk {
  const noteSamples = Math.round(sampleRate * seconds);
  const gapSamples = Math.round(sampleRate * gapSeconds);
  const fadeSamples = Math.round(sampleRate * fadeSeconds);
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

/** A short, soft rising two-note chime: Varys heard its name and is listening. */
export function wakeChime(): AudioChunk {
  return notes([660, 880], 0.07, 0, 0.2, 0.01);
}

/** A softer falling two-note tone: the conversation closed and Varys stopped listening. */
export function closingTone(): AudioChunk {
  return notes([880, 587], 0.09, 0, 0.12);
}

/** One short, soft note: Varys heard the request and is on it. Said instead of "On it.". */
export function heardTone(): AudioChunk {
  return notes([784], 0.08, 0, 0.12);
}

/** Two quiet low ticks: the work is taking a while. Said instead of "Working on it.". */
export function workingTone(): AudioChunk {
  return notes([440, 440], 0.05, 0.12, 0.08);
}
