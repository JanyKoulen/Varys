import { defined } from "../core/defined.js";
import { readEditedFile } from "../core/files.js";
import { jsonMistakeWords } from "../core/json-mistake.js";
import { varysPaths } from "../core/paths.js";
import { errorCode, errorMessage, recordOrEmpty } from "../core/unknown.js";
import {
  optionalChoice,
  optionalLanguage,
  optionalNumber,
  optionalObject,
  optionalString,
  type SpokenLanguage,
  VoiceConfigError,
} from "./config-values.js";
import { openaiKey } from "./openai-http.js";
import {
  isLocal,
  type ProviderChoice,
  type ProviderContext,
  type ProviderKey,
  type ProviderSettingsContext,
  type VoiceProvider,
} from "./provider.js";
import { Secret } from "./secret.js";
import type { SpeechToTextProvider } from "./speech-to-text/provider.js";
import { findSpeechToTextProvider, speechToTextProviders } from "./speech-to-text/providers.js";
import type { TextToSpeechProvider } from "./text-to-speech/provider.js";
import { findTextToSpeechProvider, textToSpeechProviders } from "./text-to-speech/providers.js";

// The "voice" section of config.json: which voice speaks, which transcription hears, the wake word,
// the live voice and how a spoken command is captured. Providers are looked up by name in the
// providers.ts lists, so this file never names one; it reads their settings and finds the API keys
// they need.

/** Which voice Varys speaks with, from text-to-speech/providers.ts, and their settings. */
export type TextToSpeechSettings = ProviderChoice;

/** Which transcription Varys hears with, from speech-to-text/providers.ts, and their settings. */
export type SpeechToTextSettings = ProviderChoice;

export interface OpenAILiveConversationSettings {
  model: string;
  voice: string;
}

export interface LiveConversationSettings {
  provider: "openai";
  openai: OpenAILiveConversationSettings;
}

export interface WakeWordSettings {
  /** Minimum acoustic confidence, 0 to 1. Lower wakes more easily but falsely more often. */
  threshold: number;
  /** How strongly decoding favours the wake phrase. Higher wakes more easily. */
  boost: number;
  /**
   * Multiplies microphone samples before detection, then clips. 1 leaves them unchanged;
   * higher values help a quiet voice.
   */
  gain: number;
}

export interface CommandCaptureSettings {
  /** Silence that ends a command. */
  pauseMs: number;
  /** Give up if no command starts within this time after the wake word. */
  listenTimeoutMs: number;
  /** Cut off a command that runs longer than this. */
  maxCommandMs: number;
}

export interface VoiceSettings {
  /**
   * The language the user speaks with Varys (`voice.language`). Unset, Varys speaks English and
   * transcription detects the language itself.
   */
  language?: SpokenLanguage;
  textToSpeech: TextToSpeechSettings;
  speechToText: SpeechToTextSettings;
  liveConversation: LiveConversationSettings;
  wakeWord: WakeWordSettings;
  commandCapture: CommandCaptureSettings;
}

export interface VoiceConfig {
  settings: VoiceSettings;
  openaiApiKey?: Secret;
  /** The API keys found, by service, for every listed provider that needs one. */
  keys: Readonly<Record<string, Secret>>;
  modelsDir: string;
}

type Env = NodeJS.ProcessEnv;

export async function loadVoiceConfig(env: Env = process.env): Promise<VoiceConfig> {
  const paths = varysPaths(env);
  return parseVoiceConfig(await readConfigFile(paths.config), { env, modelsDir: paths.models });
}

async function readConfigFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readEditedFile(path);
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new VoiceConfigError(jsonMistakeWords(path, text, errorMessage(error)));
  }
}

function isMissingFile(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

export function parseVoiceConfig(
  raw: unknown,
  options: { env: Env; modelsDir: string },
): VoiceConfig {
  const root = optionalObject(raw, "config");
  const voice = optionalObject(root.voice, "voice");
  const liveConversation = parseLiveConversation(voice.liveConversation);
  const language = optionalLanguage(voice.language, "voice.language");
  const shared = {
    liveVoice: liveConversation.openai.voice,
    ...defined({ language: language?.tag }),
  };
  const settings: VoiceSettings = {
    ...defined({ language }),
    textToSpeech: parseChoice(
      voice.textToSpeech,
      "voice.textToSpeech",
      textToSpeechProviders,
      shared,
    ),
    speechToText: parseChoice(
      voice.speechToText,
      "voice.speechToText",
      speechToTextProviders,
      shared,
    ),
    liveConversation,
    wakeWord: parseWakeWord(voice.wakeWord),
    commandCapture: parseCommandCapture(voice.commandCapture),
  };
  const keys: Record<string, Secret> = {};
  for (const key of providerKeys()) {
    const found = resolveKey(root, key, options.env);
    if (found !== undefined) keys[key.service] = found;
  }
  const openaiApiKey = keys[openaiKey.service];
  return {
    settings,
    keys,
    modelsDir: options.modelsDir,
    ...defined({ openaiApiKey }),
  };
}

type ListedProvider = Pick<VoiceProvider<unknown, unknown, unknown>, "name" | "settings">;

/**
 * Which provider `<path>.provider` picks, and each listed provider's settings from
 * `<path>.<name>`, so a mistake in any of them shows at once, not when it is first used.
 */
function parseChoice(
  raw: unknown,
  path: string,
  providers: readonly ListedProvider[],
  shared: Omit<ProviderSettingsContext, "path">,
): ProviderChoice {
  const section = optionalObject(raw, path);
  const names = providers.map((provider) => provider.name);
  const settings: Record<string, unknown> = {};
  for (const provider of providers) {
    const context: ProviderSettingsContext = { ...shared, path: `${path}.${provider.name}` };
    settings[provider.name] = provider.settings(
      optionalObject(section[provider.name], context.path),
      context,
    );
  }
  return {
    provider: optionalChoice(section.provider, `${path}.provider`, names, names[0] ?? "openai"),
    providers: settings,
  };
}

/** The keys any listed provider or the live voice needs, one per service, OpenAI first. */
export function providerKeys(): ProviderKey[] {
  const keys = new Map<string, ProviderKey>([[openaiKey.service, openaiKey]]);
  for (const provider of [...textToSpeechProviders, ...speechToTextProviders]) {
    if (provider.key !== undefined) keys.set(provider.key.service, provider.key);
  }
  return [...keys.values()];
}

/** A key from `<service>.apiKey` in config.json, or else from its environment variable. */
function resolveKey(root: Record<string, unknown>, key: ProviderKey, env: Env): Secret | undefined {
  const section = optionalObject(root[key.service], key.service);
  const fromConfig = section.apiKey;
  if (fromConfig !== undefined && typeof fromConfig !== "string") {
    throw new VoiceConfigError(`${key.service}.apiKey must be a string`);
  }
  // Setup leaves an empty "apiKey" for the user to fill in: that is no key yet.
  const value = (fromConfig?.trim() || env[key.env])?.trim();
  return value === undefined || value === "" ? undefined : new Secret(value);
}

/** One kind of provider: the voices Varys speaks with, or the transcriptions it hears with. */
export interface ProviderKind<Made, Dependencies> {
  /** Where its choice is in config.json, e.g. "voice.textToSpeech". */
  path: string;
  /** What it does, for messages, e.g. "text-to-speech". */
  what: string;
  /** What one is called, for messages, e.g. "voice". */
  noun: string;
  /** Every one Varys has, the default first. */
  providers: readonly VoiceProvider<unknown, Made, Dependencies>[];
}

/**
 * Makes the provider `choice` picks, with its settings. One that needs a key and has none
 * can't be made: the message says where the key goes, or which provider needs none.
 */
export function createProvider<Made, Dependencies>(
  config: VoiceConfig,
  kind: ProviderKind<Made, Dependencies>,
  choice: ProviderChoice,
  dependencies: Dependencies,
): Made {
  const provider = kind.providers.find((listed) => listed.name === choice.provider);
  if (provider === undefined) {
    throw new VoiceConfigError(`There is no ${kind.noun} called "${choice.provider}".`);
  }
  return provider.create(
    choice.providers[provider.name],
    providerContext(config, provider, kind),
    dependencies,
  );
}

function providerContext(
  config: VoiceConfig,
  provider: { readonly title: string; readonly key?: ProviderKey },
  kind: Pick<ProviderKind<unknown, unknown>, "path" | "what" | "providers">,
): ProviderContext {
  if (provider.key === undefined) return { modelsDir: config.modelsDir };
  const key = config.keys[provider.key.service];
  if (key === undefined) {
    const { service, env } = provider.key;
    const local = kind.providers.find(isLocal);
    throw new VoiceConfigError(
      `${provider.title} ${kind.what} needs an API key. Set "${service}.apiKey" in ` +
        `~/.varys/config.json or the ${env} environment variable` +
        (local === undefined ? "." : `, or set "${kind.path}.provider" to "${local.name}".`),
    );
  }
  return { modelsDir: config.modelsDir, key };
}

function parseLiveConversation(raw: unknown): LiveConversationSettings {
  const path = "voice.liveConversation";
  const section = optionalObject(raw, path);
  const openai = optionalObject(section.openai, `${path}.openai`);
  return {
    provider: optionalChoice(section.provider, `${path}.provider`, ["openai"], "openai"),
    openai: {
      model: optionalString(openai.model, `${path}.openai.model`) ?? "gpt-live-1",
      voice: optionalString(openai.voice, `${path}.openai.voice`) ?? "marin",
    },
  };
}

function parseWakeWord(raw: unknown): WakeWordSettings {
  const path = "voice.wakeWord";
  const section = optionalObject(raw, path);
  return {
    threshold:
      optionalNumber(section.threshold, `${path}.threshold`, { min: 0.01, max: 0.99 }) ?? 0.1,
    boost: optionalNumber(section.boost, `${path}.boost`, { min: 0.1, max: 10 }) ?? 2,
    gain: optionalNumber(section.gain, `${path}.gain`, { min: 1, max: 8 }) ?? 2,
  };
}

function parseCommandCapture(raw: unknown): CommandCaptureSettings {
  const path = "voice.commandCapture";
  const section = optionalObject(raw, path);
  return {
    pauseMs: optionalNumber(section.pauseMs, `${path}.pauseMs`, { min: 200, max: 3000 }) ?? 800,
    listenTimeoutMs:
      optionalNumber(section.listenTimeoutMs, `${path}.listenTimeoutMs`, {
        min: 1000,
        max: 30_000,
      }) ?? 6000,
    maxCommandMs:
      optionalNumber(section.maxCommandMs, `${path}.maxCommandMs`, { min: 2000, max: 60_000 }) ??
      15_000,
  };
}

/**
 * The voice and transcription config.json picks, read leniently for setup and the doctor: a name
 * Varys doesn't have gives undefined, and starting Varys says what is wrong with it.
 */
export function pickedProviders(raw: unknown): {
  textToSpeech?: TextToSpeechProvider;
  speechToText?: SpeechToTextProvider;
} {
  const name = (key: string, fallback: string) => {
    const provider = recordOrEmpty(recordOrEmpty(recordOrEmpty(raw).voice)[key]).provider;
    return typeof provider === "string" ? provider : fallback;
  };
  const textToSpeech = findTextToSpeechProvider(
    name("textToSpeech", textToSpeechProviders[0]?.name ?? "openai"),
  );
  const speechToText = findSpeechToTextProvider(
    name("speechToText", speechToTextProviders[0]?.name ?? "openai"),
  );
  return defined({ textToSpeech, speechToText });
}

/** The API keys the picked voice and transcription need, one per service. */
export function pickedKeys(raw: unknown): ProviderKey[] {
  const picked = pickedProviders(raw);
  const keys = new Map<string, ProviderKey>();
  for (const provider of [picked.textToSpeech, picked.speechToText]) {
    if (provider?.key !== undefined) keys.set(provider.key.service, provider.key);
  }
  return [...keys.values()];
}

/**
 * The language the user speaks with Varys, read leniently for what isn't voice, such as the
 * agent's instructions: a bad value gives undefined, and starting the voice says what is wrong.
 */
export function spokenLanguage(raw: unknown): SpokenLanguage | undefined {
  const voice = recordOrEmpty(recordOrEmpty(raw).voice);
  try {
    return optionalLanguage(voice.language, "voice.language");
  } catch {
    return undefined;
  }
}
