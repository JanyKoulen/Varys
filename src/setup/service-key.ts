import { isRecord, recordOrEmpty } from "../core/unknown.js";
import type { ProviderKey } from "../voice/provider.js";

// A cloud service's API key, e.g. OpenAI's or ElevenLabs': where it is, without ever showing
// it, and whether it is a real key at all.

export type KeySource = "config" | "env";

/** A service's key and where it came from. */
export interface FoundKey {
  value: string;
  source: KeySource;
}

/**
 * Where a service's key comes from, in the order the voice module reads it: `<service>.apiKey`
 * in config.json first, then the environment variable. Empty values don't count.
 */
export function findServiceKey(
  config: unknown,
  key: ProviderKey,
  env: NodeJS.ProcessEnv,
): KeySource | undefined {
  return readServiceKey(config, key, env)?.source;
}

/** A service's key and where it came from, in the order the voice module reads it. */
export function readServiceKey(
  config: unknown,
  key: ProviderKey,
  env: NodeJS.ProcessEnv,
): FoundKey | undefined {
  const fromConfig = recordOrEmpty(recordOrEmpty(config)[key.service]).apiKey;
  if (typeof fromConfig === "string" && fromConfig.trim() !== "") {
    return { value: fromConfig.trim(), source: "config" };
  }
  const fromEnv = env[key.env];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return { value: fromEnv.trim(), source: "env" };
  }
  return undefined;
}

/** Names where the key is without ever showing it. */
export function describeServiceKeySource(key: ProviderKey, source: KeySource): string {
  return source === "config"
    ? `"${key.service}.apiKey" in ~/.varys/config.json`
    : `the ${key.env} environment variable`;
}

/** Whether config.json has a `<service>.apiKey`, even an empty one. */
export function hasKeySlot(config: unknown, service: string): boolean {
  const section = recordOrEmpty(config)[service];
  return isRecord(section) && "apiKey" in section;
}

/** Example values people paste by accident, such as `sk-...`. Real keys never contain these. */
export function isPlaceholderKey(key: string): boolean {
  const value = key.trim();
  return (
    value.includes("...") ||
    value.includes("…") ||
    /^sk-?$/i.test(value) ||
    /^sk-x+$/i.test(value) ||
    /^(your|replace|insert|paste)|your[-_ ]?(openai[-_ ]?)?(api[-_ ]?)?key|placeholder|example|[<>]/i.test(
      value,
    )
  );
}

/** What to say about a key that is a placeholder, without showing it. */
export function placeholderWarning(key: ProviderKey, source: KeySource): string {
  return (
    `The ${key.title} key in ${describeServiceKeySource(key, source)} is a placeholder, not a real key. ` +
    `Replace it with your key from ${key.page}, ` +
    "or run `varys setup --local` for voices that run on this computer."
  );
}

/**
 * The config without an empty `<service>.apiKey`. Setup writes the empty slot so users can see
 * where the key goes, but the voice module treats an empty string as invalid.
 */
export function withoutEmptyKey(config: unknown, service: string): unknown {
  if (!isRecord(config) || !isRecord(config[service])) return config;
  const { apiKey, ...rest } = config[service];
  if (typeof apiKey !== "string" || apiKey.trim() !== "") {
    return config;
  }
  return { ...config, [service]: rest };
}
