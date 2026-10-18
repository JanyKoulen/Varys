import type { SpeechToText } from "../../core/index.js";
import { encodeWav } from "../audio.js";
import type { OpenAISpeechToTextSettings } from "../config.js";
import { type FetchLike, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";

export interface OpenAISpeechToTextOptions extends OpenAISpeechToTextSettings {
  apiKey: Secret;
  fetch?: FetchLike;
}

export function createOpenAISpeechToText(options: OpenAISpeechToTextOptions): SpeechToText {
  return {
    async transcribe(audio) {
      if (audio.length === 0) return "";
      const form = new FormData();
      form.append("model", options.model);
      form.append("file", new Blob([encodeWav(audio, 16_000)], { type: "audio/wav" }), "audio.wav");
      for (const keyword of options.keywords) form.append("keywords[]", keyword);
      for (const language of options.languages) form.append("languages[]", language);
      const response = await postOpenAI({
        apiKey: options.apiKey,
        path: "/audio/transcriptions",
        body: form,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
      const result: unknown = await response.json();
      if (typeof result !== "object" || result === null || !("text" in result)) {
        throw new Error("OpenAI transcription response had no text");
      }
      return typeof result.text === "string" ? result.text.trim() : "";
    },
  };
}
