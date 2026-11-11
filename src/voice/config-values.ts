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
