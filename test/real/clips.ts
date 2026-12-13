import type { TextToSpeech } from "../../src/core/providers.js";
import { createDownsampler } from "../../src/sensors/pcm.js";
import { pcm16ToFloat } from "../../src/voice/audio.js";

/** What a clip holds: the name in a sentence, the wake phrase, or neither. */
export type ClipKind = "name" | "wake" | "none";

export interface Clip {
  voice: string;
  kind: ClipKind;
  text: string;
  /** 16 kHz mono, as every device sends it, with half a second of quiet on each side. */
  audio: Int16Array;
  /** How long Kokoro spoke, without the quiet around it. */
  seconds: number;
}

/** Two American and two British voices, a woman and a man each. */
export const voices = ["af_heart", "am_michael", "bf_emma", "bm_george"] as const;

/**
 * What the clips say. The sentences without the name hold words that sound like it, or the rest
 * of a wake phrase, so a wake word or transcription that hears the name too readily shows.
 */
export const sentences: readonly { kind: ClipKind; text: string }[] = [
  { kind: "wake", text: "Hey Varys" },
  { kind: "wake", text: "Hey Varys, turn on the lights." },
  { kind: "name", text: "Varys, what's the weather like today?" },
  { kind: "name", text: "Hey Varys, play some music in the kitchen." },
  { kind: "name", text: "Can you ask Varys to check my mail?" },
  { kind: "name", text: "Okay Varys, remind me after lunch." },
  { kind: "none", text: "The Ferris wheel was closed all week." },
  { kind: "none", text: "Paris is lovely in the spring." },
  { kind: "none", text: "Hey there, play some music in the kitchen." },
  { kind: "none", text: "Very nice, thank you so much." },
  { kind: "none", text: "Can you check the weather for tomorrow?" },
];

const rate = 16_000;

/** Says `text` in `voice` and returns it as 16 kHz mono with quiet around it. */
export async function speak(tts: TextToSpeech, text: string, voice: string) {
  const parts: Float32Array[] = [];
  let sampleRate = 24_000;
  for await (const chunk of await tts.synthesize(text, voice)) {
    parts.push(pcm16ToFloat(chunk.samples));
    sampleRate = chunk.sampleRate;
  }
  const spoken = createDownsampler(sampleRate, rate)(joinFloats(parts));
  const audio = new Int16Array(spoken.length + rate);
  audio.set(spoken, rate / 2);
  return { audio, seconds: spoken.length / rate };
}

export async function makeClips(tts: TextToSpeech): Promise<Clip[]> {
  const clips: Clip[] = [];
  for (const voice of voices) {
    for (const { kind, text } of sentences) {
      clips.push({ voice, kind, text, ...(await speak(tts, text, voice)) });
    }
  }
  return clips;
}

/** The words of a sentence, lower case, without punctuation: "what's" stays one word. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z']+/)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter((word) => word !== "");
}

/** Feeds `audio` in 100 ms pieces, as a microphone would. */
export function* pieces(audio: Int16Array, size = 1600): Generator<Int16Array> {
  for (let i = 0; i < audio.length; i += size) yield audio.subarray(i, i + size);
}

function joinFloats(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
