export type OpenAIKeySource = "config" | "env";

export interface FoundOpenAIKey {
  key: string;
  source: OpenAIKeySource;
  /** The value is a placeholder copied from an example, such as `sk-...`, not a real key. */
  placeholder: boolean;
}

/** Example values people paste by accident. Real OpenAI keys never contain these. */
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

/**
 * Where the OpenAI key comes from, in the same order the voice module reads it: `openai.apiKey`
 * in config.json first, then the OPENAI_API_KEY environment variable. Empty values don't count.
 */
export function findOpenAIKey(config: unknown, env: NodeJS.ProcessEnv): FoundOpenAIKey | undefined {
  const openai =
    typeof config === "object" && config !== null
      ? (config as Record<string, unknown>).openai
      : undefined;
  const fromConfig =
    typeof openai === "object" && openai !== null
      ? (openai as Record<string, unknown>).apiKey
      : undefined;
  if (typeof fromConfig === "string" && fromConfig.trim() !== "") {
    return { key: fromConfig.trim(), source: "config", placeholder: isPlaceholderKey(fromConfig) };
  }
  const fromEnv = env.OPENAI_API_KEY;
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return { key: fromEnv.trim(), source: "env", placeholder: isPlaceholderKey(fromEnv) };
  }
  return undefined;
}

export function placeholderWarning(found: FoundOpenAIKey): string {
  return (
    `The OpenAI key in ${describeKeySource(found.source)} is a placeholder, not a real key. ` +
    "Replace it with your key from https://platform.openai.com/api-keys, " +
    "or run `varys setup --local` for voices that run on this computer."
  );
}

/**
 * The config without an empty `openai.apiKey`. Setup writes the empty slot so users can see
 * where the key goes, but the voice module treats an empty string as invalid.
 */
export function withoutEmptyKey(config: unknown): unknown {
  if (typeof config !== "object" || config === null) {
    return config;
  }
  const root = config as Record<string, unknown>;
  const openai = root.openai;
  if (typeof openai !== "object" || openai === null) {
    return config;
  }
  const { apiKey, ...rest } = openai as Record<string, unknown>;
  if (typeof apiKey !== "string" || apiKey.trim() !== "") {
    return config;
  }
  return { ...root, openai: rest };
}

/** Names the source without ever showing the key. */
export function describeKeySource(source: OpenAIKeySource): string {
  return source === "config"
    ? '"openai.apiKey" in ~/.varys/config.json'
    : "the OPENAI_API_KEY environment variable";
}
