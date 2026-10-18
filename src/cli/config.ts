import { readFile } from "node:fs/promises";
import { z } from "zod";

// The agent and device sections of ~/.varys/config.json. Voice and vision read their own
// sections from the same file.

const agentName = z.enum(["claude-code", "codex"]);

const toolEntry = z.union([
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
    /** Tools for requests made in a live voice conversation. Speech is easy to fake, so few. */
    conversationTools: z.array(toolEntry).default([]),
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

const fileSchema = z
  .object({
    agent: agentConfigSchema.prefault({}),
    devices: devicesConfigSchema.prefault({}),
  })
  .loose();

export type AgentConfig = z.infer<typeof agentConfigSchema>;
export type DevicesConfig = z.infer<typeof devicesConfigSchema>;
export interface AppConfig {
  agent: AgentConfig;
  devices: DevicesConfig;
}

export class ConfigError extends Error {}

export function parseAppConfig(raw: unknown): AppConfig {
  const result = fileSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new ConfigError(`config.json has problems:\n${z.prettifyError(result.error)}`);
  }
  return { agent: result.data.agent, devices: result.data.devices };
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

export type SpeechMode = "openai" | "local";

/**
 * The config `varys setup` writes. OpenAI voices are the default because they sound best; local
 * mode runs speech recognition and synthesis on this computer instead. No key is written here:
 * the OpenAI key comes from OPENAI_API_KEY or is added to the file by the user.
 */
export function defaultConfig(
  mode: SpeechMode,
  agent: AgentConfig["default"],
): Record<string, unknown> {
  return {
    agent: { default: agent, maxRunsPerDay: 100 },
    devices: {},
    voice: {
      textToSpeech: { provider: mode === "local" ? "kokoro" : "openai" },
      speechToText: { provider: mode === "local" ? "parakeet" : "openai" },
    },
    vision: { detector: { provider: "rf-detr-nano" } },
  };
}
