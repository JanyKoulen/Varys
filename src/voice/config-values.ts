/** Reading one value of config.json's voice settings, with the setting's path in every error. */

export class VoiceConfigError extends Error {
  override name = "VoiceConfigError";
}

export function optionalObject(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VoiceConfigError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new VoiceConfigError(`${path} must be a non-empty string`);
  }
  return value;
}

export function optionalStringList(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    throw new VoiceConfigError(`${path} must be a list of non-empty strings`);
  }
  return value as string[];
}

export function optionalNumber(
  value: unknown,
  path: string,
  range: { min: number; max: number },
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new VoiceConfigError(`${path} must be a number`);
  }
  if (value < range.min || value > range.max) {
    throw new VoiceConfigError(`${path} must be between ${range.min} and ${range.max}`);
  }
  return value;
}

export function optionalChoice<T extends string>(
  value: unknown,
  path: string,
  choices: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value === "string" && (choices as readonly string[]).includes(value)) {
    return value as T;
  }
  const list = choices.map((choice) => `"${choice}"`).join(", ");
  throw new VoiceConfigError(`${path} must be one of ${list}`);
}

/** The language the user speaks with Varys. */
export interface SpokenLanguage {
  /** Its language tag, such as "sv" or "pt-BR". */
  tag: string;
  /** Its name in English, such as "Swedish", for what Varys tells its agent and live voice. */
  name: string;
}

/** A language tag such as "sv", "en-GB" or "pt-BR", checked against the languages Node knows. */
export function optionalLanguage(value: unknown, path: string): SpokenLanguage | undefined {
  if (value === undefined) return undefined;
  const problem = new VoiceConfigError(
    `${path} must be a language code such as "en", "sv", "de" or "pt-BR"`,
  );
  if (typeof value !== "string") throw problem;
  let tag: string;
  try {
    tag = Intl.getCanonicalLocales(value.trim())[0] ?? "";
  } catch {
    throw problem;
  }
  if (!/^[a-z]{2,3}(-|$)/.test(tag)) throw problem;
  const name = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(tag);
  if (name === undefined) throw problem;
  return { tag, name };
}

/** The language part of a tag, which most speech services take: "pt" for "pt-BR". */
export function baseLanguage(tag: string): string {
  return new Intl.Locale(tag).language;
}
