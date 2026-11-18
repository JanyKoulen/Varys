import type { ModelSpec } from "../core/model-store.js";
import type { Secret } from "./secret.js";

/**
 * An API key a cloud provider needs. It is read from `"<service>": { "apiKey": "…" }` in
 * config.json, or else from the environment variable.
 */
export interface ProviderKey {
  /** The section of config.json that holds the key, e.g. "openai". A service's providers share it. */
  service: string;
  /** How Varys names the service to the user, e.g. "OpenAI". */
  title: string;
  /** e.g. "OPENAI_API_KEY". */
  env: string;
  /** Where to make a key, for messages. */
  page: string;
  /** A free, quick request that tells a working key from one the service turns down. */
  check: KeyCheckRequest;
}

/** How to ask a service whether a key works, without spending anything. */
export interface KeyCheckRequest {
  url: string;
  /** The headers that carry the key. */
  headers(key: string): Record<string, string>;
  /**
   * The statuses the service answers a key it turns down with. Any other failure says nothing
   * about the key, e.g. a key allowed to speak but not to read the account.
   */
  rejected: readonly number[];
}

/** What a provider reads its settings with. */
export interface ProviderSettingsContext {
  /** Where its section of config.json is, for messages, e.g. "voice.textToSpeech.openai". */
  path: string;
  /** The live voice's voice, which a voice of the same service takes as its default. */
  liveVoice: string;
  /**
   * The language tag the user speaks with Varys, such as "sv" or "pt-BR", from `voice.language`.
   * Unset, Varys speaks English and a transcription detects the language itself.
   */
  language?: string;
}

/** What a provider is made with. */
export interface ProviderContext {
  modelsDir: string;
  /** Its API key: always set for a provider that needs one. */
  key?: Secret;
}

/**
 * A voice or a transcription Varys can use, picked by `name` in config.json. Each one lives in
 * its own file and is listed once, in text-to-speech/providers.ts or speech-to-text/providers.ts;
 * nothing else in Varys names it.
 */
export interface VoiceProvider<Settings, Made, Dependencies> {
  /** What `"provider"` says in config.json, e.g. "kokoro". */
  readonly name: string;
  /** How Varys names it to the user, e.g. "Kokoro". */
  readonly title: string;
  /** What it is like next to the others, in a few words, for setup's list: "the most lifelike voices". */
  readonly about: string;
  /** A cloud provider's API key. */
  readonly key?: ProviderKey;
  /** The models a provider that runs on this computer needs; setup downloads them. */
  readonly models?: readonly ModelSpec[];
  /**
   * Reads its own section of config.json, `voice.<kind>.<name>`, filling in defaults. Throws a
   * VoiceConfigError that names the setting for a value it can't use.
   */
  settings(section: Record<string, unknown>, context: ProviderSettingsContext): Settings;
  /** `dependencies` replaces what it would otherwise reach for, such as `fetch`, in tests. */
  create(settings: Settings, context: ProviderContext, dependencies: Dependencies): Made;
}

/** Runs on this computer, so nothing said leaves it. */
export function isLocal(provider: { readonly models?: readonly ModelSpec[] }): boolean {
  return provider.models !== undefined;
}

/** Which provider is picked, and every listed provider's settings. */
export interface ProviderChoice {
  /** The picked provider's name. */
  provider: string;
  /**
   * Each listed provider's settings by name, with defaults filled in, so a backup can be made
   * as well as the one picked.
   */
  providers: Readonly<Record<string, unknown>>;
}

/** One provider's settings from a choice. */
export function settingsOf<Settings>(
  choice: ProviderChoice,
  provider: Pick<VoiceProvider<Settings, unknown, unknown>, "name" | "settings">,
): Settings {
  return choice.providers[provider.name] as Settings;
}
