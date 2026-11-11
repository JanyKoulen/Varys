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
  const section =
    typeof config === "object" && config !== null
      ? (config as Record<string, unknown>)[key.service]
      : undefined;
  const fromConfig =
    typeof section === "object" && section !== null
      ? (section as Record<string, unknown>).apiKey
      : undefined;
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
  const section =
    typeof config === "object" && config !== null
      ? (config as Record<string, unknown>)[service]
      : undefined;
  return typeof section === "object" && section !== null && "apiKey" in section;
}
