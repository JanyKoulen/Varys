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
