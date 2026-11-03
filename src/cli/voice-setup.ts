import type { SpeechToText, TextToSpeech } from "../core/providers.js";
import {
  createSpeechToText,
  createTextToSpeech,
  isModelInstalled,
  kokoroModel,
  parakeetModel,
  type VoiceConfig,
} from "../voice/index.js";
import {
  commonPhrases,
  createSpeechStore,
  withSpeechCache,
} from "../voice/text-to-speech/cache.js";
import { findSystemVoice } from "../voice/text-to-speech/system.js";
import { checkOpenAIKey, type KeyCheck } from "./openai-check.js";
import { progressPhrases } from "./progress-talk.js";
import { withSpeechFallback, withTranscriptionFallback } from "./voice-fallback.js";

export interface VoiceChoice {
  textToSpeech?: TextToSpeech;
  speechToText?: SpeechToText;
  /** Which transcription is used, for the status line. */
  transcription?: string;
  /** False when OpenAI can't be used: no key, or the key was rejected. */
  openaiUsable: boolean;
  /**
   * Whether conversations use the OpenAI live voice: there is a working key and the voices are
   * OpenAI's. With local voices, nothing said goes to OpenAI.
   */
  liveVoice: boolean;
  status: string[];
}

export interface VoiceSetupDependencies {
  createTextToSpeech: (config: VoiceConfig) => TextToSpeech;
  createSpeechToText: (config: VoiceConfig) => SpeechToText;
  localModels: () => Promise<{ kokoro: boolean; parakeet: boolean }>;
  checkKey: (key: string) => Promise<KeyCheck>;
  /**
   * The voice built into the computer, such as macOS's `say`: the backup when the local Kokoro
   * voice isn't installed, so Varys can still say that OpenAI is unreachable.
   */
  systemVoice?: () => Promise<{ label: string; textToSpeech: TextToSpeech } | undefined>;
}

function defaults(config: VoiceConfig): VoiceSetupDependencies {
  return {
    createTextToSpeech,
    createSpeechToText,
    localModels: async () => ({
      kokoro: await isModelInstalled(config.modelsDir, kokoroModel),
      parakeet: await isModelInstalled(config.modelsDir, parakeetModel),
    }),
    checkKey: (key) => checkOpenAIKey(key),
    systemVoice: () => findSystemVoice(),
  };
}

function withTextToSpeech(config: VoiceConfig, provider: "kokoro"): VoiceConfig {
  const settings = config.settings;
  return {
    ...config,
    settings: { ...settings, textToSpeech: { ...settings.textToSpeech, provider } },
  };
}

function withSpeechToText(config: VoiceConfig, provider: "parakeet"): VoiceConfig {
  const settings = config.settings;
  return {
    ...config,
    settings: { ...settings, speechToText: { ...settings.speechToText, provider } },
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Picks the voice and transcription providers. The OpenAI key is checked up front so a bad key
 * shows up at startup, not as silence later. When the local Kokoro and Parakeet models are
 * installed they back up OpenAI: used directly if OpenAI can't be used, or as a runtime
 * fallback if a request fails.
 */
export async function chooseVoice(
  config: VoiceConfig,
  options: {
    /** Where the key came from, for messages; see `findOpenAIKey`. */
    keySource?: string;
    /** The key is a copied placeholder: treat OpenAI as unusable without asking it. */
    keyIsPlaceholder?: boolean;
    /** Where short sentences said in the OpenAI voice are kept between runs. */
    speechCacheDir?: string;
    warn: (line: string) => void;
    log: (line: string) => void;
  },
  deps: VoiceSetupDependencies = defaults(config),
): Promise<VoiceChoice> {
  const { warn, log } = options;
  const settings = config.settings;
  const usesOpenAI =
    settings.textToSpeech.provider === "openai" || settings.speechToText.provider === "openai";

  let openaiUsable = config.openaiApiKey !== undefined && options.keyIsPlaceholder !== true;
  if (usesOpenAI && openaiUsable && config.openaiApiKey !== undefined) {
    const check = await deps.checkKey(config.openaiApiKey.reveal());
    if (!check.ok && check.rejected) {
      openaiUsable = false;
      const from = options.keySource === undefined ? "" : ` from ${options.keySource}`;
      warn(
        `OpenAI rejected the API key${from}. Fix it, or remove it and run \`varys setup --local\` ` +
          "(keys are at https://platform.openai.com/api-keys).",
      );
    } else if (!check.ok) {
      warn(`Could not check the OpenAI key (${check.detail}); trying it anyway.`);
    }
  }

  const local = usesOpenAI ? await deps.localModels() : { kokoro: false, parakeet: false };
  if (usesOpenAI && config.openaiApiKey === undefined && (local.kokoro || local.parakeet)) {
    // Without this, a forgotten key only shows as "instead of OpenAI" in the status line.
    warn(
      'No OpenAI key, so Varys uses the voices on this computer and has no live voice. Put your key in "openai.apiKey" in ~/.varys/config.json or set OPENAI_API_KEY (keys are at https://platform.openai.com/api-keys), or run `varys setup --local` to stay local.',
    );
  }
  const choice: VoiceChoice = { openaiUsable, liveVoice: usesOpenAI && openaiUsable, status: [] };

  if (settings.textToSpeech.provider === "kokoro") {
    try {
      choice.textToSpeech = deps.createTextToSpeech(config);
      choice.status.push("kokoro voice");
    } catch (error) {
      warn(`Speech output is off: ${message(error)}`);
    }
  } else {
    const kokoro = local.kokoro
      ? {
          label: "local Kokoro voice",
          tts: deps.createTextToSpeech(withTextToSpeech(config, "kokoro")),
        }
      : await (deps.systemVoice ?? (async () => undefined))().then((found) =>
          found === undefined ? undefined : { label: found.label, tts: found.textToSpeech },
        );
    if (!openaiUsable) {
      if (kokoro === undefined) {
        warn(
          config.openaiApiKey === undefined
            ? 'Speech output is off: OpenAI voices need an API key (OPENAI_API_KEY or "openai.apiKey").'
            : "Speech output is off until the OpenAI key is fixed, or install the local voice with `varys setup --local`.",
        );
      } else {
        choice.textToSpeech = kokoro.tts;
        choice.status.push(
          local.kokoro ? "kokoro voice (instead of OpenAI)" : `${kokoro.label} (instead of OpenAI)`,
        );
      }
    } else {
      // Short things said again and again play at once; the common ones are said ahead.
      // They are kept on disk too, so they play at once from the first time each day.
      const tts = config.settings.textToSpeech.openai;
      const openai = withSpeechCache(deps.createTextToSpeech(config), {
        ...(options.speechCacheDir === undefined
          ? {}
          : {
              store: createSpeechStore(options.speechCacheDir, {
                voice: JSON.stringify([tts.model, tts.voice, tts.instructions ?? ""]),
              }),
            }),
      });
      void openai.warm([...commonPhrases, ...progressPhrases]);
      choice.textToSpeech =
        kokoro === undefined
          ? openai
          : withSpeechFallback(openai, kokoro.tts, {
              primaryLabel: "OpenAI voice",
              fallbackLabel: kokoro.label,
              log,
            });
      choice.status.push(
        kokoro === undefined
          ? "openai voice"
          : local.kokoro
            ? "openai voice (kokoro as backup)"
            : `openai voice (${kokoro.label} as backup)`,
      );
    }
  }

  if (settings.speechToText.provider === "parakeet") {
    try {
      choice.speechToText = deps.createSpeechToText(config);
      choice.transcription = "parakeet";
    } catch (error) {
      warn(`Spoken commands are off: ${message(error)}`);
    }
  } else {
    const parakeet = local.parakeet
      ? deps.createSpeechToText(withSpeechToText(config, "parakeet"))
      : undefined;
    if (!openaiUsable) {
      if (parakeet === undefined) {
        warn(
          config.openaiApiKey === undefined
            ? 'Spoken commands are off: OpenAI transcription needs an API key (OPENAI_API_KEY or "openai.apiKey").'
            : "Spoken commands are off until the OpenAI key is fixed, or install local transcription with `varys setup --local`.",
        );
      } else {
        choice.speechToText = parakeet;
        choice.transcription = "parakeet, instead of OpenAI";
      }
    } else {
      const openai = deps.createSpeechToText(config);
      choice.speechToText =
        parakeet === undefined
          ? openai
          : withTranscriptionFallback(openai, parakeet, {
              primaryLabel: "OpenAI transcription",
              fallbackLabel: "local Parakeet transcription",
              log,
            });
      choice.transcription = parakeet === undefined ? "openai" : "openai, parakeet as backup";
    }
  }
  return choice;
}
