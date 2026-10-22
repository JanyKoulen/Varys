import { readFile, rename, writeFile } from "node:fs/promises";
import { z } from "zod";

// The agent and device sections of ~/.varys/config.json. Voice and vision read their own
// sections from the same file.

const agentName = z.enum(["claude-code", "codex"]);

const toolEntry = z.union([
  z.object({ kind: z.literal("user") }).strict(),
  z.object({ kind: z.literal("read") }).strict(),
  z.object({ kind: z.literal("web") }).strict(),
  z
    .object({
      kind: z.literal("mcp"),
      server: z.string().min(1),
      tools: z.array(z.string()).optional(),
    })
    .strict(),
]);

export const agentConfigSchema = z
  .object({
    default: agentName.default("claude-code"),
    maxRunsPerDay: z.number().int().min(1).max(10_000).default(100),
    /**
     * Tools for requests made in a live voice conversation. By default the user's own agent
     * settings decide, and the agent asks out loud before anything hard to undo.
     */
    conversationTools: z.array(toolEntry).default([{ kind: "user" }]),
    claudeCode: z
      .object({
        model: z.string().min(1).optional(),
        maxBudgetUsd: z.number().positive().optional(),
      })
      .strict()
      .prefault({}),
    codex: z
      .object({ model: z.string().min(1).optional() })
      .strict()
      .prefault({}),
  })
  .strict();

export const devicesConfigSchema = z
  .object({
    /** Where to speak when an event didn't come from a device, e.g. scheduled routines. */
    speaker: z.string().min(1).optional(),
    /** Camera for `look` without a device id. */
    camera: z.string().min(1).optional(),
  })
  .strict();

export const conversationConfigSchema = z
  .object({
    /**
     * What "Hey Varys" starts. "agent" opens a conversation in which the coding agent answers
     * directly, in Varys's one voice. "command" transcribes one request and runs the matching
     * user_said routine. "live" opens a GPT-Live conversation that hands tasks to the agent.
     */
    mode: z.enum(["agent", "command", "live"]).default("command"),
    /** How the live conversation addresses the user. */
    userName: z.string().min(1).max(60).default("the user"),
    tone: z.string().min(1).max(500).optional(),
    /** A live conversation closes after this long without anyone speaking. */
    idleSeconds: z.number().int().min(5).max(600).default(30),
  })
  .strict();

const fileSchema = z
  .object({
    agent: agentConfigSchema.prefault({}),
    devices: devicesConfigSchema.prefault({}),
    conversation: conversationConfigSchema.prefault({}),
  })
  .loose();

export type AgentConfig = z.infer<typeof agentConfigSchema>;
export type DevicesConfig = z.infer<typeof devicesConfigSchema>;
export type ConversationConfig = z.infer<typeof conversationConfigSchema>;
export interface AppConfig {
  agent: AgentConfig;
  devices: DevicesConfig;
  conversation: ConversationConfig;
}

export class ConfigError extends Error {}

export function parseAppConfig(raw: unknown): AppConfig {
  const result = fileSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new ConfigError(`config.json has problems:\n${z.prettifyError(result.error)}`);
  }
  return {
    agent: result.data.agent,
    devices: result.data.devices,
    conversation: result.data.conversation,
  };
}

export async function readConfigFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`config.json is not valid JSON: ${reason}`);
  }
}

/**
 * Moves a config from a GPT-Live conversation to one the agent answers itself. Returns true
 * if it changed the file.
 */
export async function switchLiveToAgent(path: string): Promise<boolean> {
  const raw = await readConfigFile(path);
  if (typeof raw !== "object" || raw === null) return false;
  const root = raw as Record<string, unknown>;
  const conversation = root.conversation;
  if (typeof conversation !== "object" || conversation === null) return false;
  if ((conversation as Record<string, unknown>).mode !== "live") return false;
  const updated = { ...root, conversation: { ...conversation, mode: "agent" } };
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  return true;
}

export type SpeechMode = "openai" | "local";

/** Whether the config uses any OpenAI service, so it needs a key. */
export function usesOpenAI(config: unknown): boolean {
  const root =
    typeof config === "object" && config !== null ? (config as Record<string, unknown>) : {};
  const voice = (root.voice ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const conversation = (root.conversation ?? {}) as Record<string, unknown>;
  return (
    (voice.textToSpeech?.provider ?? "openai") === "openai" ||
    (voice.speechToText?.provider ?? "openai") === "openai" ||
    conversation.mode === "live"
  );
}

/**
 * The config `varys setup` writes. OpenAI voices are the default because they sound best; local
 * mode runs speech recognition and synthesis on this computer instead. With OpenAI voices it
 * includes an empty `openai.apiKey` so the user can see where their key goes. "Hey Varys" opens
 * a conversation in which the agent answers directly.
 */
export function defaultConfig(
  mode: SpeechMode,
  agent: AgentConfig["default"],
): Record<string, unknown> {
  return {
    ...(mode === "openai" ? { openai: { apiKey: "" } } : {}),
    agent: { default: agent, maxRunsPerDay: 100 },
    devices: {},
    voice: {
      textToSpeech: { provider: mode === "local" ? "kokoro" : "openai" },
      speechToText: { provider: mode === "local" ? "parakeet" : "openai" },
    },
    vision: { detector: { provider: "rf-detr-nano" } },
    conversation: { mode: "agent" },
  };
}
