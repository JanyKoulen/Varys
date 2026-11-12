import { readFile, rename, writeFile } from "node:fs/promises";
import { z } from "zod";
import { type CommandAgentSpec, commandAgentSchema } from "../agents/command.js";
import type { AgentKind, AgentSettings } from "../agents/kind.js";
import { agentKinds, builtInAgents, defaultAgentId, noAgentId } from "../agents/kinds.js";
import { soundEventNames } from "../core/sounds.js";
import type { ComputerAudioSettings } from "../sensors/computer-audio.js";
import { cameraDeviceId, type NetworkCameraSettings } from "../sensors/network-camera.js";
import { type PlaceSettings, type Role, roles } from "../server/places.js";
import { pickedKeys, pickedProviders } from "../voice/config.js";

// The agent, places and conversation sections of ~/.varys/config.json. Voice and vision read
// their own sections from the same file.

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

const agentId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "agent ids are lowercase letters, digits and dashes");

/** Each agent's own section, e.g. `claudeCode: { model }`, with what may go in it. */
const agentSections = Object.fromEntries(
  builtInAgents.flatMap((kind) =>
    kind.settings === undefined ? [] : [[kind.settings.key, kind.settings.schema.prefault({})]],
  ),
);

const agentSchema = z
  .object({
    /**
     * The agent Varys starts for voice requests and routines, by its id. "none" starts none: the
     * user's own sessions use Varys's tools, and spoken requests go to the one they work in.
     */
    default: z.string().min(1).default(defaultAgentId),
    maxRunsPerDay: z.number().int().min(1).max(10_000).default(100),
    /**
     * Tools for requests made in a live voice conversation. By default the user's own agent
     * settings decide, and the agent asks out loud before anything hard to undo.
     */
    conversationTools: z.array(toolEntry).default([{ kind: "user" }]),
    /** Any other agent that runs from the command line, by an id of the user's choosing. */
    custom: z.record(agentId, commandAgentSchema).default({}),
    ...agentSections,
  })
  .strict()
  .superRefine((agent, context) => {
    const builtIn = builtInAgents.map((kind) => kind.id);
    for (const id of Object.keys(agent.custom as Record<string, unknown>)) {
      if (builtIn.includes(id) || id === noAgentId) {
        context.addIssue({
          code: "custom",
          path: ["custom", id],
          message: `"${id}" is ${id === noAgentId ? "taken" : "built in"}; give this agent another id`,
        });
      }
    }
    const ids = [...builtIn, ...Object.keys(agent.custom as Record<string, unknown>), noAgentId];
    if (!ids.includes(agent.default)) {
      context.addIssue({
        code: "custom",
        path: ["default"],
        message: `must be one of ${ids.map((id) => `"${id}"`).join(", ")}`,
      });
    }
  });

const deviceRef = z.string().min(1).max(128);
const placeId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "place names are lowercase letters, digits and dashes");

/**
 * A place: which devices belong to it, which project folders its sessions may reach, and the
 * device picked for each role. Unpicked roles use any of its devices that is on.
 */
export const placeConfigSchema = z
  .object({
    devices: z.union([z.literal("all"), z.array(deviceRef).min(1)]).default("all"),
    folders: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]).default("all"),
    microphone: deviceRef.optional(),
    camera: deviceRef.optional(),
    speaker: deviceRef.optional(),
  })
  .strict();

export const placesConfigSchema = z
  .record(placeId, placeConfigSchema)
  .refine((places) => Object.keys(places).length > 0, "needs at least one place")
  .default({ home: { devices: "all", folders: "all" } });

export const conversationConfigSchema = z
  .object({
    /** How the live voice addresses the user. */
    userName: z.string().min(1).max(60).default("the user"),
    tone: z.string().min(1).max(500).optional(),
    /**
     * A conversation stays open this long after Varys last answered, so a follow-up after a
     * pause needs no wake word. It closes sooner on "that's all" or when the user leaves.
     */
    quietSeconds: z.number().int().min(5).max(600).default(180),
    /**
     * Short sounds tell the user that Varys heard them and that the work is taking a while, in
     * place of words such as "On it." or "Searching the web.". False says the words.
     */
    statusSounds: z.boolean().default(true),
    /**
     * Clear speech close to a device gets Varys's attention without the wake word: it answers
     * what was for it and asks "Was that for me?" when it can't tell.
     */
    attention: z.boolean().default(true),
    /**
     * Varys learns the user's voice from "Hey Varys" and from speech that names it, and from
     * then on only speech in that voice gets its attention or reaches the agent: a TV or a
     * guest doesn't, however close. False goes by loudness alone, as before it knew the voice.
     */
    onlyYourVoice: z.boolean().default(true),
    /**
     * Each run records a tape on this computer, in ~/.varys/tapes, for a week: when speech was
     * heard, what the live voice sent and where the user's words went, never the audio. The
     * tests can play a tape again to see how Varys does with it now. False records nothing.
     */
    tapes: z.boolean().default(true),
  })
  .strict();

export const soundsConfigSchema = z
  .object({
    /**
     * Microphones listen for everyday sounds, such as a doorbell or a smoke alarm, on this
     * computer, and each one heard becomes an event routines can run on.
     */
    enabled: z.boolean().default(true),
    /** Which sounds to listen for, e.g. `["doorbell", "smoke_alarm"]`. Unset means all. */
    listen: z
      .array(
        z.string().refine((name) => soundEventNames.includes(name), {
          message: `must be one of ${soundEventNames.join(", ")}`,
        }),
      )
      .optional(),
  })
  .strict();

const fileSchema = z
  .object({
    agent: agentSchema.prefault({}),
    places: placesConfigSchema,
    conversation: conversationConfigSchema.prefault({}),
    /**
     * On a Mac, Varys hears and speaks through the Mac's own microphone and speaker, with its
     * echo cancelling, instead of through the console page in Chrome. False goes back to Chrome.
     */
    macAudio: z.boolean().default(true),
    /**
     * On Linux and Windows, Varys hears and speaks through the computer's own microphone and
     * speaker, so no browser tab has to stay open. False goes back to the console page. An
     * object picks the devices by the sound system's names, and `noEcho` says the microphone
     * doesn't hear the speaker (headphones), so Varys keeps listening while it talks.
     */
    computerAudio: z
      .union([
        z.boolean(),
        z
          .object({
            microphone: z.string().min(1).optional(),
            speaker: z.string().min(1).optional(),
            noEcho: z.boolean().optional(),
          })
          .strict(),
      ])
      .default(true),
    /**
     * Cameras Varys reads by address: on the network, or plugged into a box without a screen.
     * A picture's or an MJPEG stream's http address is read directly; an rtsp:// stream or
     * /dev/video0 needs ffmpeg. Each is a device named by `name`, with a camera only.
     */
    cameras: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(40),
            url: z
              .string()
              .refine(
                (url) => /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(url) || url.startsWith("/dev/"),
                {
                  message:
                    "must be an address such as rtsp://… or http://…, or a /dev/video device",
                },
              ),
            framesPerSecond: z.number().min(0.2).max(10).optional(),
          })
          .strict(),
      )
      .default([])
      .refine(
        (cameras) =>
          new Set(cameras.map((camera) => cameraDeviceId(camera.name))).size === cameras.length,
        { message: "each camera needs a name of its own" },
      ),
    sounds: soundsConfigSchema.prefault({}),
  })
  .loose();

export interface AgentConfig {
  /** The agent Varys starts for voice requests and routines, by its id, e.g. "claude-code". */
  default: string;
  maxRunsPerDay: number;
  conversationTools: z.infer<typeof toolEntry>[];
  /** Command-line agents config.json adds, by id. */
  custom: Record<string, CommandAgentSpec>;
  /** Each agent's own settings, by its id, e.g. its model. */
  settings: Record<string, AgentSettings>;
}
export type ConversationConfig = z.infer<typeof conversationConfigSchema>;
export type SoundsConfig = z.infer<typeof soundsConfigSchema>;
export interface AppConfig {
  agent: AgentConfig;
  places: Record<string, PlaceSettings>;
  conversation: ConversationConfig;
  macAudio: boolean;
  /** Undefined when it is turned off. */
  computerAudio: ComputerAudioSettings | undefined;
  cameras: NetworkCameraSettings[];
  sounds: SoundsConfig;
}

export class ConfigError extends Error {}

/**
 * `conversation.mode` picked one of three ways to talk ("agent", "command", "live"); there is
 * one now, so the setting is dropped. `idleSeconds` closed a conversation after 30 seconds of
 * quiet; conversations now stay open for minutes (`quietSeconds`), so it is dropped too.
 */
function withoutMode(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const root = raw as Record<string, unknown>;
  const conversation = root.conversation;
  if (
    typeof conversation !== "object" ||
    conversation === null ||
    !("mode" in conversation || "idleSeconds" in conversation)
  ) {
    return raw;
  }
  const { mode: _mode, idleSeconds: _idle, ...rest } = conversation as Record<string, unknown>;
  return { ...root, conversation: rest };
}

/**
 * Before places, `devices.speaker` and `devices.camera` named the speaker and camera for
 * events without a device. They become the one place's picks.
 */
function withPlaces(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const { devices, ...root } = raw as Record<string, unknown>;
  if (root.places !== undefined || typeof devices !== "object" || devices === null) return root;
  const old = devices as Record<string, unknown>;
  const home: Record<string, unknown> = { devices: "all", folders: "all" };
  for (const role of ["speaker", "camera"] as const) {
    if (typeof old[role] === "string" && old[role] !== "") home[role] = old[role];
  }
  return { ...root, places: { home } };
}

export function parseAppConfig(raw: unknown): AppConfig {
  const result = fileSchema.safeParse(withPlaces(withoutMode(raw ?? {})));
  if (!result.success) {
    throw new ConfigError(`config.json has problems:\n${z.prettifyError(result.error)}`);
  }
  const {
    default: agent,
    maxRunsPerDay,
    conversationTools,
    custom,
    ...sections
  } = result.data.agent;
  return {
    agent: {
      default: agent,
      maxRunsPerDay,
      conversationTools,
      custom: custom as Record<string, CommandAgentSpec>,
      settings: Object.fromEntries(
        builtInAgents.map((kind) => [
          kind.id,
          (kind.settings === undefined
            ? {}
            : (sections as Record<string, unknown>)[kind.settings.key]) as AgentSettings,
        ]),
      ),
    },
    places: result.data.places,
    conversation: result.data.conversation,
    macAudio: result.data.macAudio,
    computerAudio:
      result.data.computerAudio === false
        ? undefined
        : result.data.computerAudio === true
          ? {}
          : result.data.computerAudio,
    cameras: result.data.cameras,
    sounds: result.data.sounds,
  };
}

async function writeConfigFile(path: string, config: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/**
 * Keeps the device picked for a role in a place, or removes the pick for automatic. Writes an
 * old `devices` section as places first, so nothing else in the file changes.
 */
export async function savePlaceChoice(
  path: string,
  place: string,
  role: Role,
  device: string | undefined,
): Promise<void> {
  const raw = withPlaces(await readConfigFile(path));
  const root = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const places = placesConfigSchema.parse(root.places);
  const current: Record<string, unknown> = {
    ...(places[place] ?? { devices: "all", folders: "all" }),
  };
  if (device === undefined) delete current[role];
  else current[role] = device;
  const ordered = Object.fromEntries(
    Object.entries(current).sort(([left], [right]) => order(left) - order(right)),
  );
  await writeConfigFile(path, { ...root, places: { ...places, [place]: ordered } });
}

/**
 * Switches config.json to online voices, OpenAI's unless another cloud voice is picked (with the
 * OpenAI key, when given), or to the voices on this computer, keeping every other setting, the
 * voices' own settings too.
 */
export async function saveVoiceChoice(
  path: string,
  mode: SpeechMode,
  apiKey?: string,
): Promise<void> {
  const raw = await readConfigFile(path);
  const root = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const voice = (typeof root.voice === "object" && root.voice !== null ? root.voice : {}) as Record<
    string,
    unknown
  >;
  const part = (key: string) =>
    (typeof voice[key] === "object" && voice[key] !== null ? voice[key] : {}) as Record<
      string,
      unknown
    >;
  // Online, a cloud voice or transcription already picked, such as ElevenLabs', stays.
  const picked = pickedProviders(root);
  const online = (provider: { name: string; models?: unknown } | undefined) =>
    provider !== undefined && provider.models === undefined ? provider.name : "openai";
  const next: Record<string, unknown> = {
    ...root,
    voice: {
      ...voice,
      textToSpeech: {
        ...part("textToSpeech"),
        provider: mode === "local" ? "kokoro" : online(picked.textToSpeech),
      },
      speechToText: {
        ...part("speechToText"),
        provider: mode === "local" ? "parakeet" : online(picked.speechToText),
      },
    },
  };
  if (apiKey !== undefined) {
    const openai = typeof root.openai === "object" && root.openai !== null ? root.openai : {};
    next.openai = { ...openai, apiKey };
  }
  await writeConfigFile(path, next);
}

/** Keeps what the live voice calls the user. */
export async function saveUserName(path: string, name: string): Promise<void> {
  const raw = await readConfigFile(path);
  const root = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const conversation =
    typeof root.conversation === "object" && root.conversation !== null ? root.conversation : {};
  await writeConfigFile(path, { ...root, conversation: { ...conversation, userName: name } });
}

const keyOrder = ["devices", "folders", ...roles];
function order(key: string): number {
  const index = keyOrder.indexOf(key);
  return index === -1 ? keyOrder.length : index;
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
 * Every agent Varys knows: the built-in ones and those config.json adds. Only the built-in ones
 * when the file can't be read; never throws, so a hook can always call it.
 */
export async function loadAgentKinds(path: string): Promise<AgentKind[]> {
  try {
    return agentKinds(parseAppConfig(await readConfigFile(path)).agent.custom);
  } catch {
    return [...builtInAgents];
  }
}

export type SpeechMode = "openai" | "local";

/** Whether the config's voice or transcription is OpenAI's, so it needs an OpenAI key. */
export function usesOpenAI(config: unknown): boolean {
  return pickedKeys(config).some((key) => key.service === "openai");
}

/**
 * The config `varys setup` writes. OpenAI voices are the default because they sound best; local
 * mode runs speech recognition and synthesis on this computer instead. With OpenAI voices it
 * includes an empty `openai.apiKey` so the user can see where their key goes; with a key, the
 * live voice hears conversations.
 */
export function defaultConfig(mode: SpeechMode, agent: string): Record<string, unknown> {
  return {
    ...(mode === "openai" ? { openai: { apiKey: "" } } : {}),
    agent: { default: agent, maxRunsPerDay: 100 },
    voice: {
      textToSpeech: { provider: mode === "local" ? "kokoro" : "openai" },
      speechToText: { provider: mode === "local" ? "parakeet" : "openai" },
    },
    vision: { detector: { provider: "rf-detr-nano" } },
  };
}
