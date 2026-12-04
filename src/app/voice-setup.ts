import { progressPhrases } from "../conversation/progress-talk.js";
import { isModelInstalled } from "../core/model-store.js";
import type { SpeechToText, TextToSpeech } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { checkOpenAIKey, type KeyCheck } from "../setup/key-check.js";
import type { VoiceConfig } from "../voice/config.js";
import { isLocal, type ProviderKey } from "../voice/provider.js";
import { createSpeechToText } from "../voice/speech-to-text/index.js";
import {
  findSpeechToTextProvider,
  speechToTextProviders,
} from "../voice/speech-to-text/providers.js";
import {
  commonPhrases,
  createSpeechStore,
  withSpeechCache,
} from "../voice/text-to-speech/cache.js";
import { createTextToSpeech } from "../voice/text-to-speech/index.js";
import {
  findTextToSpeechProvider,
  textToSpeechProviders,
} from "../voice/text-to-speech/providers.js";
import { findSystemVoice } from "../voice/text-to-speech/system.js";
import { withSpeechFallback, withTranscriptionFallback } from "./voice-fallback.js";

// Picks how Varys speaks and hears at start: the voice and transcription config.json names, a local
// one behind each cloud one when its models are installed, and a plain warning, not silence, when a
// key is missing or turned down.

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
  /**
   * Whether speech-to-text runs on this computer, alone or as the backup, so conversations can
   * go on when OpenAI can't be reached.
   */
  localTranscription?: boolean;
  /** Whether the transcription used runs on this computer, so nothing heard leaves it. */
  transcribesHere?: boolean;
  status: string[];
  /** What is wrong with the voice the user picked, said out loud once after a conversation. */
  problem?: string;
}

export interface VoiceSetupDependencies {
  createTextToSpeech: (config: VoiceConfig) => TextToSpeech;
  createSpeechToText: (config: VoiceConfig) => SpeechToText;
  /** Whether each provider that runs on this computer has its models installed, by name. */
  localModels: () => Promise<Record<string, boolean>>;
  /** Asks OpenAI whether its key works. */
  checkKey: (key: string) => Promise<KeyCheck>;
  /**
   * The voice built into the computer, such as macOS's `say`: the backup when no local voice is
   * installed, so Varys can still say that its voice is unreachable.
   */
  systemVoice?: () => Promise<{ label: string; textToSpeech: TextToSpeech } | undefined>;
}

function defaults(config: VoiceConfig): VoiceSetupDependencies {
  return {
    createTextToSpeech,
    createSpeechToText,
    localModels: async () => {
      const installed: Record<string, boolean> = {};
      for (const provider of [...textToSpeechProviders, ...speechToTextProviders]) {
        if (provider.models === undefined) continue;
        const each = await Promise.all(
          provider.models.map((model) => isModelInstalled(config.modelsDir, model)),
        );
        installed[provider.name] = each.every(Boolean);
      }
      return installed;
    },
    checkKey: (key) => checkOpenAIKey(key),
    systemVoice: () => findSystemVoice(),
  };
}

function withTextToSpeech(config: VoiceConfig, provider: string): VoiceConfig {
  const settings = config.settings;
  return {
    ...config,
    settings: { ...settings, textToSpeech: { ...settings.textToSpeech, provider } },
  };
}

function withSpeechToText(config: VoiceConfig, provider: string): VoiceConfig {
  const settings = config.settings;
  return {
    ...config,
    settings: { ...settings, speechToText: { ...settings.speechToText, provider } },
  };
}

/** Where a missing key goes, for messages: ` (OPENAI_API_KEY or "openai.apiKey")`. */
function keyHint(key: ProviderKey | undefined): string {
  return key === undefined ? "" : ` (${key.env} or "${key.service}.apiKey")`;
}

/**
 * Picks the voice and transcription providers named in the config. OpenAI's key is checked up
 * front so a bad key shows up at startup, not as silence later. A cloud provider is backed up by
 * the local voice and transcription when their models are installed: used directly if the cloud
 * one can't be used, or as a runtime fallback if a request fails.
 */
export async function chooseVoice(
  config: VoiceConfig,
  options: {
    /** Where the OpenAI key came from, for messages; see `readServiceKey`. */
    keySource?: string;
    /** The OpenAI key is a copied placeholder: treat OpenAI as unusable without asking it. */
    keyIsPlaceholder?: boolean;
    /** Where short sentences said in a cloud voice are kept between runs. */
    speechCacheDir?: string;
    warn: (line: string) => void;
    log: (line: string) => void;
  },
  deps: VoiceSetupDependencies = defaults(config),
): Promise<VoiceChoice> {
  const { warn, log } = options;
  const settings = config.settings;
  const voice = findTextToSpeechProvider(settings.textToSpeech.provider);
  const ears = findSpeechToTextProvider(settings.speechToText.provider);
  if (voice === undefined || ears === undefined) {
    throw new Error("the config names a voice or transcription Varys doesn't have");
  }
  const usesOpenAI = voice.key?.service === "openai" || ears.key?.service === "openai";

  let openaiUsable = config.openaiApiKey !== undefined && options.keyIsPlaceholder !== true;
  /** OpenAI turned the key down, as it does once a key expires or is deleted. */
  let keyRejected = false;
  if (usesOpenAI && openaiUsable && config.openaiApiKey !== undefined) {
    const check = await deps.checkKey(config.openaiApiKey.reveal());
    if (!check.ok && check.rejected) {
      openaiUsable = false;
      keyRejected = true;
      const from = options.keySource === undefined ? "" : ` from ${options.keySource}`;
      warn(
        `OpenAI rejected the API key${from}. Fix it, or remove it and run \`varys setup --local\` ` +
          "(keys are at https://platform.openai.com/api-keys).",
      );
    } else if (!check.ok) {
      warn(`Could not check the OpenAI key (${check.detail}); trying it anyway.`);
    }
  }
  const usable = (key: ProviderKey | undefined) =>
    key === undefined ||
    (key.service === "openai" ? openaiUsable : config.keys[key.service] !== undefined);

  const local = isLocal(voice) && isLocal(ears) ? {} : await deps.localModels();
  const localVoice = textToSpeechProviders.find((p) => isLocal(p) && local[p.name] === true);
  const localEars = speechToTextProviders.find((p) => isLocal(p) && local[p.name] === true);
  if (usesOpenAI && config.openaiApiKey === undefined && (localVoice || localEars)) {
    // Without this, a forgotten key only shows as "instead of OpenAI" in the status line.
    warn(
      'No OpenAI key, so Varys uses the voices on this computer and has no live voice. Put your key in "openai.apiKey" in ~/.varys/config.json or set OPENAI_API_KEY (keys are at https://platform.openai.com/api-keys), or run `varys setup --local` to stay local.',
    );
  }
  const choice: VoiceChoice = { openaiUsable, liveVoice: usesOpenAI && openaiUsable, status: [] };
  if (keyRejected) {
    // The terminal's warning goes unseen when the user talks to Varys from across the room.
    choice.problem =
      "By the way, OpenAI turned down my API key, so I'm using the voice on this computer. Run varys setup in a terminal to give me a new key.";
  }

  if (isLocal(voice)) {
    try {
      choice.textToSpeech = deps.createTextToSpeech(config);
      choice.status.push(`${voice.name} voice`);
    } catch (error) {
      warn(`Speech output is off: ${errorMessage(error)}`);
    }
  } else {
    const localBackup = (() => {
      if (localVoice === undefined) return undefined;
      try {
        return {
          label: `local ${localVoice.title} voice`,
          short: localVoice.name,
          instead: `${localVoice.name} voice`,
          tts: deps.createTextToSpeech(withTextToSpeech(config, localVoice.name)),
        };
      } catch (error) {
        // A mistake in the backup's settings costs only the backup, never the voice picked.
        warn(`The local ${localVoice.title} voice isn't used as a backup: ${errorMessage(error)}`);
        return undefined;
      }
    })();
    const backup =
      localBackup ??
      (await (deps.systemVoice ?? (async () => undefined))().then((found) =>
        found === undefined
          ? undefined
          : {
              label: found.label,
              short: found.label,
              instead: found.label,
              tts: found.textToSpeech,
            },
      ));
    const key = voice.key;
    if (!usable(key)) {
      const missing = key === undefined || config.keys[key.service] === undefined;
      if (backup === undefined) {
        warn(
          missing
            ? `Speech output is off: ${voice.title} voices need an API key${keyHint(key)}.`
            : `Speech output is off until the ${voice.title} key is fixed, or install the local voice with \`varys setup --local\`.`,
        );
      } else {
        choice.textToSpeech = backup.tts;
        choice.status.push(`${backup.instead} (instead of ${voice.title})`);
        if (missing && key !== undefined && key.service !== "openai") {
          warn(
            `No ${key.title} key, so Varys speaks with the ${backup.label}. Put your key in ` +
              `"${key.service}.apiKey" in ~/.varys/config.json or set ${key.env} (keys are at ${key.page}).`,
          );
        }
      }
    } else {
      // Short things said again and again play at once; the common ones are said ahead.
      // They are kept on disk too, so they play at once from the first time each day.
      const made = deps.createTextToSpeech(config);
      const same = voice.sameVoice?.(settings.textToSpeech.providers[voice.name]);
      let primary: TextToSpeech = made;
      if (same !== undefined) {
        const cached = withSpeechCache(made, {
          ...(options.speechCacheDir === undefined
            ? {}
            : { store: createSpeechStore(options.speechCacheDir, { voice: same }) }),
        });
        void cached.warm([...commonPhrases, ...progressPhrases]);
        primary = cached;
      }
      choice.textToSpeech =
        backup === undefined
          ? primary
          : withSpeechFallback(primary, backup.tts, {
              primaryLabel: `${voice.title} voice`,
              fallbackLabel: backup.label,
              log,
            });
      choice.status.push(
        backup === undefined
          ? `${voice.name} voice`
          : `${voice.name} voice (${backup.short} as backup)`,
      );
    }
  }

  if (isLocal(ears)) {
    try {
      choice.speechToText = deps.createSpeechToText(config);
      choice.transcription = ears.name;
      choice.localTranscription = true;
      choice.transcribesHere = true;
    } catch (error) {
      warn(`Spoken commands are off: ${errorMessage(error)}`);
    }
  } else {
    const backup =
      localEars === undefined
        ? undefined
        : {
            provider: localEars,
            stt: deps.createSpeechToText(withSpeechToText(config, localEars.name)),
          };
    const key = ears.key;
    if (!usable(key)) {
      if (backup === undefined) {
        warn(
          key === undefined || config.keys[key.service] === undefined
            ? `Spoken commands are off: ${ears.title} transcription needs an API key${keyHint(key)}.`
            : `Spoken commands are off until the ${ears.title} key is fixed, or install local transcription with \`varys setup --local\`.`,
        );
      } else {
        choice.speechToText = backup.stt;
        choice.transcription = `${backup.provider.name}, instead of ${ears.title}`;
        choice.localTranscription = true;
        choice.transcribesHere = true;
      }
    } else {
      const primary = deps.createSpeechToText(config);
      choice.speechToText =
        backup === undefined
          ? primary
          : withTranscriptionFallback(primary, backup.stt, {
              primaryLabel: `${ears.title} transcription`,
              fallbackLabel: `local ${backup.provider.title} transcription`,
              log,
            });
      choice.transcription =
        backup === undefined ? ears.name : `${ears.name}, ${backup.provider.name} as backup`;
      if (backup !== undefined) choice.localTranscription = true;
    }
  }
  return choice;
}
