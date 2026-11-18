import { isRecord, recordOrEmpty } from "../core/unknown.js";
import type { ProviderKey } from "../voice/provider.js";

export type KeySource = "config" | "env";

/**
 * Where a service's key comes from, in the order the voice module reads it: `<service>.apiKey`
 * in config.json first, then the environment variable. Empty values don't count.
 */
export function findServiceKey(
  config: unknown,
  key: ProviderKey,
  env: NodeJS.ProcessEnv,
): KeySource | undefined {
  const fromConfig = recordOrEmpty(recordOrEmpty(config)[key.service]).apiKey;
  if (typeof fromConfig === "string" && fromConfig.trim() !== "") return "config";
  const fromEnv = env[key.env];
  return fromEnv !== undefined && fromEnv.trim() !== "" ? "env" : undefined;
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

/** A service's key and where it came from, in the order the voice module reads it. */
export function readServiceKey(
  config: unknown,
  key: ProviderKey,
  env: NodeJS.ProcessEnv,
): { value: string; source: KeySource } | undefined {
  const source = findServiceKey(config, key, env);
  if (source === undefined) return undefined;
  const value =
    source === "config" ? recordOrEmpty(recordOrEmpty(config)[key.service]).apiKey : env[key.env];
  return { value: String(value).trim(), source };
}
