import type { AudioStream, TextToSpeech } from "../../core/index.js";
import { pcm16Chunks } from "../audio.js";
import type { OpenAITextToSpeechSettings } from "../config.js";
import { type FetchLike, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";

/** The speech endpoint's `pcm` format is raw mono PCM16 at 24 kHz. */
const pcmSampleRate = 24_000;

export interface OpenAITextToSpeechOptions extends OpenAITextToSpeechSettings {
  apiKey: Secret;
  fetch?: FetchLike;
}

export function createOpenAITextToSpeech(options: OpenAITextToSpeechOptions): TextToSpeech {
  return {
    async synthesize(text, voice) {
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
      });
      const body = response.body;
      if (body === null) throw new Error("OpenAI speech response had no audio");
      return pcm16Chunks(body, pcmSampleRate) satisfies AudioStream;
    },
  };
}
