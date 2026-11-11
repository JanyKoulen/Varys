import type { AudioStream, TextToSpeech } from "../../core/index.js";
import { endWhenIdle, pcm16Chunks, SpeechStalled } from "../audio.js";
import { optionalString } from "../config-values.js";
import { type FetchLike, openaiKey, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";
import type { TextToSpeechProvider } from "./providers.js";

export interface OpenAITextToSpeechSettings {
  model: string;
  voice: string;
  instructions?: string;
}

/**
 * How the OpenAI voice says things. Without it the model reads like a narrator; Varys is
 * talking with someone in the room.
 */
export const conversationalStyle =
  "You're talking with a friend in the same room. Sound relaxed, warm and natural, at an " +
  "easy conversational pace, with the rise and fall of everyday speech. Don't sound like a " +
  "narrator, an announcer or someone reading aloud.";

/** The speech endpoint's `pcm` format is raw mono PCM16 at 24 kHz. */
const pcmSampleRate = 24_000;
/** Speech streams without pauses this long; a longer one means the download stalled. */
const stallMs = 3000;
/** The first audio of a sentence comes well within this. */
const firstAudioMs = 10_000;
/**
 * Nobody speaks faster than this many characters a second, so less audio than that for the
 * text means the download stopped partway through rather than at the end.
 */
const fastestCharsPerSecond = 30;

export interface OpenAITextToSpeechOptions extends OpenAITextToSpeechSettings {
  apiKey: Secret;
  fetch?: FetchLike;
}

export function createOpenAITextToSpeech(options: OpenAITextToSpeechOptions): TextToSpeech {
  return {
    async synthesize(text, voice, signal) {
      const download = new AbortController();
      if (signal?.aborted === true) download.abort();
      signal?.addEventListener("abort", () => download.abort(), { once: true });
      const response = await postOpenAI({
        apiKey: options.apiKey,
        path: "/audio/speech",
        body: JSON.stringify({
          model: options.model,
          voice: voice ?? options.voice,
          input: text,
          response_format: "pcm",
          ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        signal: download.signal,
      });
      const body = response.body;
      if (body === null) throw new Error("OpenAI speech response had no audio");
      let stalled = false;
      const audio = endWhenIdle(
        pcm16Chunks(body, pcmSampleRate),
        stallMs,
        () => {
          stalled = true;
          download.abort();
        },
        firstAudioMs,
      );
      return (async function* () {
        let samples = 0;
        for await (const chunk of audio) {
          samples += chunk.samples.length;
          yield chunk;
        }
        if (!stalled || signal?.aborted === true) return;
        const seconds = samples / pcmSampleRate;
        if (seconds < text.length / fastestCharsPerSecond) {
          throw new SpeechStalled(
            `OpenAI speech stopped after ${seconds.toFixed(1)}s of audio for ${text.length} characters`,
          );
        }
      })() satisfies AudioStream;
    },
  };
}

/** OpenAI's voice: `"provider": "openai"`, the default. */
export const openaiTextToSpeech: TextToSpeechProvider<OpenAITextToSpeechSettings> = {
  name: "openai",
  title: "OpenAI",
  key: openaiKey,
  settings(section, { path, liveVoice }) {
    const instructions =
      section.instructions === ""
        ? ""
        : optionalString(section.instructions, `${path}.instructions`);
    return {
      model: optionalString(section.model, `${path}.model`) ?? "gpt-4o-mini-tts",
      // Answers are spoken in the live voice's own voice unless another one is set.
      voice: optionalString(section.voice, `${path}.voice`) ?? liveVoice,
      // An empty string turns the style off.
      ...(instructions === "" ? {} : { instructions: instructions ?? conversationalStyle }),
    };
  },
  create(settings, { key }, { fetch }) {
    if (key === undefined) throw new Error("OpenAI's voice needs an API key");
    return createOpenAITextToSpeech({
      ...settings,
      apiKey: key,
      ...(fetch === undefined ? {} : { fetch }),
    });
  },
  sameVoice: (settings) =>
    JSON.stringify([settings.model, settings.voice, settings.instructions ?? ""]),
};
