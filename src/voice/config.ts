import { readFile } from "node:fs/promises";
import { varysPaths } from "../core/index.js";
import { Secret } from "./secret.js";

export interface OpenAITextToSpeechSettings {
  model: string;
  voice: string;
  instructions?: string;
}

export interface KokoroTextToSpeechSettings {
  voice: string;
  speed: number;
}

export interface TextToSpeechSettings {
  provider: "openai" | "kokoro";
  openai: OpenAITextToSpeechSettings;
  kokoro: KokoroTextToSpeechSettings;
}

export interface OpenAISpeechToTextSettings {
  model: string;
  /** Literal terms that may appear in the audio, such as names. */
  keywords: string[];
  /** Expected input languages as ISO codes. Empty means detect automatically. */
  languages: string[];
}

export interface SpeechToTextSettings {
  provider: "openai" | "parakeet";
  openai: OpenAISpeechToTextSettings;
}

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
  textToSpeech: TextToSpeechSettings;
  speechToText: SpeechToTextSettings;
  liveConversation: LiveConversationSettings;
  wakeWord: WakeWordSettings;
  commandCapture: CommandCaptureSettings;
}

export interface VoiceConfig {
  settings: VoiceSettings;
  openaiApiKey?: Secret;
  modelsDir: string;
}

export class VoiceConfigError extends Error {
  override name = "VoiceConfigError";
}

type Env = NodeJS.ProcessEnv;

export async function loadVoiceConfig(env: Env = process.env): Promise<VoiceConfig> {
  const paths = varysPaths(env);
  return parseVoiceConfig(await readConfigFile(paths.config), { env, modelsDir: paths.models });
}

async function readConfigFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new VoiceConfigError(`config.json is not valid JSON: ${reason}`);
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function parseVoiceConfig(
  raw: unknown,
  options: { env: Env; modelsDir: string },
): VoiceConfig {
  const root = optionalObject(raw, "config");
  const voice = optionalObject(root.voice, "voice");
  const liveConversation = parseLiveConversation(voice.liveConversation);
  const settings: VoiceSettings = {
    // Answers are spoken in the live voice's own voice unless another one is set.
    textToSpeech: parseTextToSpeech(voice.textToSpeech, liveConversation.openai.voice),
    speechToText: parseSpeechToText(voice.speechToText),
    liveConversation,
    wakeWord: parseWakeWord(voice.wakeWord),
    commandCapture: parseCommandCapture(voice.commandCapture),
  };
  const openaiApiKey = resolveOpenAIKey(root.openai, options.env);
  return {
    settings,
    modelsDir: options.modelsDir,
    ...(openaiApiKey === undefined ? {} : { openaiApiKey }),
  };
}

/**
 * How the OpenAI voice says things. Without it the model reads like a narrator; Varys is
 * talking with someone in the room.
 */
export const conversationalStyle =
  "You're talking with a friend in the same room. Sound relaxed, warm and natural, at an " +
  "easy conversational pace, with the rise and fall of everyday speech. Don't sound like a " +
  "narrator, an announcer or someone reading aloud.";

function parseTextToSpeech(raw: unknown, liveVoice: string): TextToSpeechSettings {
  const path = "voice.textToSpeech";
  const section = optionalObject(raw, path);
  const openai = optionalObject(section.openai, `${path}.openai`);
  const kokoro = optionalObject(section.kokoro, `${path}.kokoro`);
  const instructions =
    openai.instructions === ""
      ? ""
      : optionalString(openai.instructions, `${path}.openai.instructions`);
  return {
    provider: optionalChoice(section.provider, `${path}.provider`, ["openai", "kokoro"], "openai"),
    openai: {
      model: optionalString(openai.model, `${path}.openai.model`) ?? "gpt-4o-mini-tts",
      voice: optionalString(openai.voice, `${path}.openai.voice`) ?? liveVoice,
      // An empty string turns the style off.
      ...(instructions === "" ? {} : { instructions: instructions ?? conversationalStyle }),
    },
    kokoro: {
      voice: optionalString(kokoro.voice, `${path}.kokoro.voice`) ?? "af_heart",
      speed: optionalNumber(kokoro.speed, `${path}.kokoro.speed`, { min: 0.5, max: 2 }) ?? 1,
    },
  };
}

function parseSpeechToText(raw: unknown): SpeechToTextSettings {
  const path = "voice.speechToText";
  const section = optionalObject(raw, path);
  const openai = optionalObject(section.openai, `${path}.openai`);
  const keywords = optionalStringList(openai.keywords, `${path}.openai.keywords`) ?? ["Varys"];
  if (keywords.some((keyword) => /[<>\r\n]/.test(keyword))) {
    throw new VoiceConfigError(`${path}.openai.keywords must not contain <, > or line breaks`);
  }
  return {
    provider: optionalChoice(
      section.provider,
      `${path}.provider`,
      ["openai", "parakeet"],
      "openai",
    ),
    openai: {
      model: optionalString(openai.model, `${path}.openai.model`) ?? "gpt-transcribe",
      keywords,
      languages: optionalStringList(openai.languages, `${path}.openai.languages`) ?? [],
    },
  };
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

function resolveOpenAIKey(raw: unknown, env: Env): Secret | undefined {
  const fromConfig = optionalString(optionalObject(raw, "openai").apiKey, "openai.apiKey");
  const key = fromConfig ?? env.OPENAI_API_KEY;
  return key === undefined || key.trim() === "" ? undefined : new Secret(key.trim());
}

function optionalObject(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new VoiceConfigError(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new VoiceConfigError(`${path} must be a non-empty string`);
  }
  return value;
}

function optionalStringList(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    throw new VoiceConfigError(`${path} must be a list of non-empty strings`);
  }
  return value as string[];
}

function optionalNumber(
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

function optionalChoice<T extends string>(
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
