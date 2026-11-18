import { type FetchLike, requestControl } from "../../core/http.js";
import type { SpeechToText } from "../../core/providers.js";
import { encodeWav } from "../audio.js";
import {
  baseLanguage,
  optionalString,
  optionalStringList,
  VoiceConfigError,
} from "../config-values.js";
import { openaiKey, postOpenAI } from "../openai-http.js";
import type { Secret } from "../secret.js";
import type { SpeechToTextProvider } from "./provider.js";

export interface OpenAISpeechToTextSettings {
  model: string;
  /** Literal terms that may appear in the audio, such as names. */
  keywords: string[];
  /** Expected input languages as ISO codes. Empty means detect automatically. */
  languages: string[];
}

export interface OpenAISpeechToTextOptions extends OpenAISpeechToTextSettings {
  apiKey: Secret;
  fetch?: FetchLike;
  /** How long a transcription may take, upload and answer together. */
  timeoutMs?: number;
}

/**
 * A transcription that takes longer than this has gone wrong: a few seconds of speech come back
 * in one or two. LiveKit's agents give a speech service 10 s per attempt; Varys allows a little
 * more, since a long answer is uploaded first. Then a backup transcription can take over.
 */
const transcriptionTimeoutMs = 15_000;

export function createOpenAISpeechToText(options: OpenAISpeechToTextOptions): SpeechToText {
  return {
    async transcribe(audio) {
      if (audio.length === 0) return "";
      const form = new FormData();
      form.append("model", options.model);
      form.append("file", new Blob([encodeWav(audio, 16_000)], { type: "audio/wav" }), "audio.wav");
      for (const keyword of options.keywords) form.append("keywords[]", keyword);
      for (const language of options.languages) form.append("languages[]", language);
      const call = requestControl({
        service: "OpenAI's transcription",
        timeoutMs: options.timeoutMs ?? transcriptionTimeoutMs,
      });
      let result: unknown;
      try {
        const response = await postOpenAI({
          apiKey: options.apiKey,
          path: "/audio/transcriptions",
          body: form,
          signal: call.signal,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        });
        result = await response.json();
      } finally {
        call.stopClock();
      }
      if (typeof result !== "object" || result === null || !("text" in result)) {
        throw new Error("OpenAI transcription response had no text");
      }
      return typeof result.text === "string" ? result.text.trim() : "";
    },
  };
}

/** OpenAI's transcription: `"provider": "openai"`, the default. */
export const openaiSpeechToText: SpeechToTextProvider<OpenAISpeechToTextSettings> = {
  name: "openai",
  title: "OpenAI",
  about: "follows accents and noisy rooms well",
  key: openaiKey,
  settings(section, { path, language }) {
    const keywords = optionalStringList(section.keywords, `${path}.keywords`) ?? ["Varys"];
    if (keywords.some((keyword) => /[<>\r\n]/.test(keyword))) {
      throw new VoiceConfigError(`${path}.keywords must not contain <, > or line breaks`);
    }
    return {
      model: optionalString(section.model, `${path}.model`) ?? "gpt-transcribe",
      keywords,
      // Set, the user's language is a hint; unset, OpenAI detects the language itself.
      languages:
        optionalStringList(section.languages, `${path}.languages`) ??
        (language === undefined ? [] : [baseLanguage(language)]),
    };
  },
  create(settings, { key }, { fetch }) {
    if (key === undefined) throw new Error("OpenAI's transcription needs an API key");
    return createOpenAISpeechToText({
      ...settings,
      apiKey: key,
      ...(fetch === undefined ? {} : { fetch }),
    });
  },
};
