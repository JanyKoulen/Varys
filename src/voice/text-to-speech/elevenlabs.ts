import { type FetchLike, requestControl } from "../../core/http.js";
import type { TextToSpeech } from "../../core/providers.js";
import { isRecord } from "../../core/unknown.js";
import {
  baseLanguage,
  optionalLanguage,
  optionalNumber,
  optionalString,
} from "../config-values.js";
import type { ProviderKey } from "../provider.js";
import type { Secret } from "../secret.js";
import type { TextToSpeechProvider } from "./provider.js";
import { firstAudioMs, streamedSpeech } from "./streamed.js";

const apiBase = "https://api.elevenlabs.io/v1";
/** `output_format=pcm_24000` streams raw mono PCM16 at 24 kHz, like OpenAI's voice. */
const pcmSampleRate = 24_000;

export const elevenlabsKey: ProviderKey = {
  service: "elevenlabs",
  title: "ElevenLabs",
  env: "ELEVENLABS_API_KEY",
  page: "https://elevenlabs.io/app/settings/api-keys",
  // A bad key gets 401; a good one allowed only to speak gets 403, which says nothing about it:
  // https://elevenlabs.io/docs/eleven-api/resources/errors
  check: {
    url: `${apiBase}/user`,
    headers: (key) => ({ "xi-api-key": key }),
    rejected: [401],
  },
};

export interface ElevenLabsTextToSpeechSettings {
  /** A voice ID from the user's ElevenLabs voices. */
  voice: string;
  /** ElevenLabs' model, e.g. "eleven_flash_v2_5", its fastest. */
  model: string;
  /** How fast it speaks, 1 being the voice's own pace. ElevenLabs' default when unset. */
  speed?: number;
  /**
   * The language it speaks, as an ISO 639-1 code such as "sv", from `voice.language` unless set
   * here. It also decides how numbers and dates are read out.
   */
  language?: string;
}

export class ElevenLabsRequestError extends Error {
  override name = "ElevenLabsRequestError";
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface ElevenLabsTextToSpeechOptions extends ElevenLabsTextToSpeechSettings {
  apiKey: Secret;
  fetch?: FetchLike;
}

/**
 * Speaks with ElevenLabs' streaming endpoint, so playback starts with the first audio:
 * https://elevenlabs.io/docs/api-reference/text-to-speech/stream
 */
export function createElevenLabsTextToSpeech(options: ElevenLabsTextToSpeechOptions): TextToSpeech {
  return {
    async synthesize(text, voice, signal) {
      const download = requestControl({
        service: "ElevenLabs' voice",
        timeoutMs: firstAudioMs,
        signal,
      });
      const id = voice ?? options.voice;
      let response: Response;
      try {
        response = await (options.fetch ?? fetch)(
          `${apiBase}/text-to-speech/${encodeURIComponent(id)}/stream?output_format=pcm_${pcmSampleRate}`,
          {
            method: "POST",
            headers: { "xi-api-key": options.apiKey.reveal(), "Content-Type": "application/json" },
            body: JSON.stringify({
              text,
              model_id: options.model,
              // Multilingual v2 refuses a language code; it tells the language from the text.
              ...(options.language === undefined || options.model.startsWith("eleven_multilingual")
                ? {}
                : { language_code: options.language }),
              ...(options.speed === undefined ? {} : { voice_settings: { speed: options.speed } }),
            }),
            signal: download.signal,
          },
        );
        if (!response.ok) throw await requestError(response, id);
      } finally {
        // From here on, streamedSpeech watches for audio that stops coming.
        download.stopClock();
      }
      const body = response.body;
      if (body === null) throw new Error("ElevenLabs speech response had no audio");
      return streamedSpeech(body, {
        sampleRate: pcmSampleRate,
        text,
        label: "ElevenLabs",
        download,
        ...(signal === undefined ? {} : { signal }),
      });
    },
  };
}

/** ElevenLabs answers `{ "detail": { "status", "message" } }`, or a list of field problems. */
async function requestError(response: Response, voice: string): Promise<ElevenLabsRequestError> {
  const text = await response.text();
  let status: string | undefined;
  let message: string | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    const detail = isRecord(parsed) ? parsed.detail : undefined;
    if (typeof detail === "string") {
      message = detail;
    } else if (Array.isArray(detail)) {
      message = detail
        .map((item: unknown) => (isRecord(item) && typeof item.msg === "string" ? item.msg : ""))
        .filter((part) => part !== "")
        .join("; ");
    } else if (isRecord(detail)) {
      if (typeof detail.status === "string") status = detail.status;
      if (typeof detail.message === "string") message = detail.message;
    }
  } catch {
    // Not JSON (a proxy or an outage): the status line below says enough.
  }
  const said = (
    message === undefined || message === ""
      ? `HTTP ${response.status} ${response.statusText}`.trim()
      : message
  ).replace(/\.$/, "");
  const hint =
    status === "voice_not_found" || response.status === 404
      ? ` Set "voice.textToSpeech.elevenlabs.voice" to the ID of one of your ElevenLabs voices (not "${voice}").`
      : "";
  return new ElevenLabsRequestError(`ElevenLabs request failed: ${said}.${hint}`, response.status);
}

/** ElevenLabs' voice: `"provider": "elevenlabs"`, with its key in `elevenlabs.apiKey`. */
export const elevenlabsTextToSpeech: TextToSpeechProvider<ElevenLabsTextToSpeechSettings> = {
  name: "elevenlabs",
  title: "ElevenLabs",
  about: "the most lifelike voices",
  key: elevenlabsKey,
  settings(section, { path, language }) {
    const speed = optionalNumber(section.speed, `${path}.speed`, { min: 0.7, max: 1.2 });
    const own = optionalLanguage(section.language, `${path}.language`)?.tag ?? language;
    return {
      // ElevenLabs' own "Talia", warm and soft-spoken. Any voice ID of the user's works.
      voice: optionalString(section.voice, `${path}.voice`) ?? "OZ0L6eISlOejga3XjDFt",
      model: optionalString(section.model, `${path}.model`) ?? "eleven_flash_v2_5",
      ...(speed === undefined ? {} : { speed }),
      ...(own === undefined ? {} : { language: baseLanguage(own) }),
    };
  },
  create(settings, { key }, { fetch }) {
    if (key === undefined) throw new Error("ElevenLabs' voice needs an API key");
    return createElevenLabsTextToSpeech({
      ...settings,
      apiKey: key,
      ...(fetch === undefined ? {} : { fetch }),
    });
  },
  sameVoice: (settings) =>
    JSON.stringify([
      "elevenlabs",
      settings.model,
      settings.voice,
      settings.speed ?? 1,
      settings.language ?? "",
    ]),
};
