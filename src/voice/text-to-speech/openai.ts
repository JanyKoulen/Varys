import type { AudioStream, TextToSpeech } from "../../core/index.js";
import { endWhenIdle, pcm16Chunks } from "../audio.js";
import type { OpenAITextToSpeechSettings } from "../config.js";
import { type FetchLike, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";

/** The speech endpoint's `pcm` format is raw mono PCM16 at 24 kHz. */
const pcmSampleRate = 24_000;
/** Speech streams without pauses this long; a longer one means the download stalled. */
const stallMs = 3000;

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
      const audio = pcm16Chunks(body, pcmSampleRate);
      return endWhenIdle(audio, stallMs, () => download.abort()) satisfies AudioStream;
    },
  };
}
