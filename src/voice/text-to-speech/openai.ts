import { type FetchLike, requestControl } from "../../core/http.js";
import type { TextToSpeech } from "../../core/providers.js";
import { optionalString } from "../config-values.js";
import { openaiKey, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";
import type { TextToSpeechProvider } from "./provider.js";
import { firstAudioMs, streamedSpeech } from "./streamed.js";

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

export interface OpenAITextToSpeechOptions extends OpenAITextToSpeechSettings {
  apiKey: Secret;
  fetch?: FetchLike;
}

export function createOpenAITextToSpeech(options: OpenAITextToSpeechOptions): TextToSpeech {
  return {
    async synthesize(text, voice, signal) {
      const download = requestControl({
        service: "OpenAI's voice",
        timeoutMs: firstAudioMs,
        signal,
      });
      let response: Response;
      try {
        response = await postOpenAI({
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
      } finally {
        // From here on, streamedSpeech watches for audio that stops coming.
        download.stopClock();
      }
      const body = response.body;
      if (body === null) throw new Error("OpenAI speech response had no audio");
      return streamedSpeech(body, {
        sampleRate: pcmSampleRate,
        text,
        label: "OpenAI",
        download,
        ...(signal === undefined ? {} : { signal }),
      });
    },
  };
}

/** OpenAI's voice: `"provider": "openai"`, the default. */
export const openaiTextToSpeech: TextToSpeechProvider<OpenAITextToSpeechSettings> = {
  name: "openai",
  title: "OpenAI",
  about: "natural, and quick to start",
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
