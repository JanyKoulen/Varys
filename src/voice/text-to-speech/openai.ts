import type { AudioStream, TextToSpeech } from "../../core/index.js";
import { endWhenIdle, pcm16Chunks, SpeechStalled } from "../audio.js";
import type { OpenAITextToSpeechSettings } from "../config.js";
import { type FetchLike, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";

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
