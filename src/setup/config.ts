import { mkdir, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type CommandAgentSpec, commandAgentSchema } from "../agents/command.js";
import { checkName } from "../agents/grants.js";
import type { AgentKind, AgentSettings } from "../agents/kind.js";
import { agentKinds, builtInAgents, defaultAgentId, noAgentId } from "../agents/kinds.js";
import { readEditedFile, writePrivateFile } from "../core/files.js";
import { jsonMistakeWords } from "../core/json-mistake.js";
import { soundEventNames } from "../core/sounds.js";
import { errorCode, errorMessage, isRecord, recordOrEmpty } from "../core/unknown.js";
import type { ComputerAudioSettings } from "../sensors/audio-backend.js";
import {
  type CastSpeakerNews,
  type CastSpeakerSettings,
  castSpeakerDeviceId,
} from "../sensors/cast-speakers.js";
import { type DeviceEntry, type DeviceKind, deviceIdFrom } from "../sensors/device-kind.js";
import { type AddedDevices, deviceKinds } from "../sensors/device-kinds.js";
import { type PlaceSettings, type Role, roles } from "../server/places.js";
import { type ConnectableAgent, connectableAgents } from "./agents.js";

// The agent, places and conversation sections of ~/.varys/config.json. Voice and vision read
// their own sections from the same file.

/** A name Claude Code can put in its allowed tools without it reading as another rule. */
const toolName = (kind: string) =>
  z
    .string()
    .min(1)
    .refine((name) => checkName(kind, name) === undefined, {
      error: (issue) => checkName(kind, String(issue.input)),
    });

// By kind, so a mistake names what is wrong with the entry, e.g. a missing `server`.
const toolEntry = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("user") }),
  z.strictObject({ kind: z.literal("read") }),
  z.strictObject({ kind: z.literal("web") }),
  z.strictObject({
    kind: z.literal("mcp"),
    server: toolName("MCP server"),
    tools: z.array(toolName("MCP tool")).exactOptional(),
  }),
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
    /**
     * Runs Varys starts by itself in any hour (routines, looking back over a conversation,
     * judging when to speak), in case something keeps starting them. What the user asks for is
     * never limited.
     */
    maxUnaskedRunsPerHour: z.number().int().min(1).max(10_000).default(60),
    /**
     * Tools for requests made in a live voice conversation. By default the user's own agent
     * settings decide, and the agent asks out loud before anything hard to undo.
     */
    conversationTools: z.array(toolEntry).default([{ kind: "user" }]),
    /** Any other agent that runs from the command line, by an id of the user's choosing. */
    custom: z.record(agentId, commandAgentSchema).default({}),
    /**
     * The user's agents that don't get Varys, as they picked in setup: setup doesn't connect
     * them, and `varys doctor` doesn't ask for them.
     */
    leftOut: z.array(z.enum(connectableAgents)).default([]),
    ...agentSections,
  })
  .strict()
  .superRefine((agent, context) => {
    const builtIn = builtInAgents.map((kind) => kind.id);
    for (const id of Object.keys(agent.custom)) {
      if (builtIn.includes(id) || id === noAgentId) {
        context.addIssue({
          code: "custom",
          path: ["custom", id],
          message: `"${id}" is ${id === noAgentId ? "taken" : "built in"}; give this agent another id`,
        });
      }
    }
    const ids = [...builtIn, ...Object.keys(agent.custom), noAgentId];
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
const placeConfigSchema = z
  .object({
    devices: z.union([z.literal("all"), z.array(deviceRef).min(1)]).default("all"),
    folders: z.union([z.literal("all"), z.array(z.string().min(1)).min(1)]).default("all"),
    microphone: deviceRef.exactOptional(),
    camera: deviceRef.exactOptional(),
    speaker: deviceRef.exactOptional(),
  })
  .strict();

const placesConfigSchema = z
  .record(placeId, placeConfigSchema)
  .refine((places) => Object.keys(places).length > 0, "needs at least one place")
  .default({ home: { devices: "all", folders: "all" } });

const conversationConfigSchema = z
  .object({
    /** How the live voice addresses the user. */
    userName: z.string().min(1).max(60).default("the user"),
    tone: z.string().min(1).max(500).exactOptional(),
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
     * When a chat wants to do something risky, Varys reads out what it wants to do and the
     * user answers yes or no out loud. False leaves the question on the chat's own screen, and
     * Varys's own chats, which have no one at their screen, don't do it.
     */
    spokenApprovals: z.boolean().default(true),
    /**
     * Each run records a tape on this computer, in ~/.varys/tapes, for a week: when speech was
     * heard, what the live voice sent and where the user's words went, never the audio. The
     * tests can play a tape again to see how Varys does with it now. False records nothing.
     */
    tapes: z.boolean().default(true),
  })
  .strict();

const soundsConfigSchema = z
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
      .exactOptional(),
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
            microphone: z.string().min(1).exactOptional(),
            speaker: z.string().min(1).exactOptional(),
            noEcho: z.boolean().exactOptional(),
          })
          .strict(),
      ])
      .default(true),
    /**
     * Cast speakers (Google Home, Nest, speakers with Chromecast built in) Varys speaks
     * through, each a device with a speaker only: found on the network by its Cast id, which
     * Varys writes in once it has found the speaker by the name it has in the Google Home app,
     * or reached at `address`.
     */
    castSpeakers: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(60),
            id: z
              .string()
              .regex(/^[a-z0-9._]{1,100}$/, "must be the id Varys found, e.g. 0f1e2d3c…")
              .exactOptional(),
            address: z
              .string()
              .refine((address) => isIP(address) !== 0, {
                message: "must be an IP address such as 192.168.1.20",
              })
              .exactOptional(),
          })
          .strict(),
      )
      .default([])
      .refine(
        (speakers) =>
          new Set(speakers.map((speaker) => castSpeakerDeviceId(speaker))).size === speakers.length,
        { message: "each speaker needs a name or id of its own" },
      ),
    /**
     * Whether Varys looks on the network for Cast speakers config.json doesn't list, so the
     * user can pick one; one only found speaks only once it is picked.
     */
    findSpeakers: z.boolean().default(true),
    /** Whether Varys looks for cameras on the network, to offer them. */
    findCameras: z.boolean().default(true),
    sounds: soundsConfigSchema.prefault({}),
  })
  .loose();

export interface AgentConfig {
  /** The agent Varys starts for voice requests and routines, by its id, e.g. "claude-code". */
  default: string;
  /** Runs Varys starts by itself, allowed in any hour. */
  maxUnaskedRunsPerHour: number;
  conversationTools: z.infer<typeof toolEntry>[];
  /** Command-line agents config.json adds, by id. */
  custom: Record<string, CommandAgentSpec>;
  /** The user's agents that don't get Varys. */
  leftOut: ConnectableAgent[];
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
  /** The devices config.json adds, such as cameras, by their kind's key. */
  addedDevices: AddedDevices;
  castSpeakers: CastSpeakerSettings[];
  findSpeakers: boolean;
  findCameras: boolean;
  sounds: SoundsConfig;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * The devices config.json adds, each kind in its own list, e.g. `cameras`. Each device has an
 * id from its name, so each needs a name of its own.
 */
const addedDevicesSchema = z
  .object(
    Object.fromEntries(deviceKinds.map((kind) => [kind.key, z.array(kind.entry).default([])])),
  )
  .superRefine((lists, context) => {
    // By name, not only by id: `varys use` and the user's voice pick a device by its name.
    const seen = new Set<string>();
    for (const kind of deviceKinds) {
      (lists[kind.key] ?? []).forEach((entry, index) => {
        const name = deviceIdFrom("device", entry.name);
        if (!seen.has(name)) seen.add(name);
        else {
          context.addIssue({
            code: "custom",
            path: [kind.key, index, "name"],
            message: `each ${kind.noun} needs a name no other device has`,
          });
        }
      });
    }
  });

/**
 * `conversation.mode` picked one of three ways to talk ("agent", "command", "live"); there is
 * one now, so the setting is dropped. `idleSeconds` closed a conversation after 30 seconds of
 * quiet; conversations now stay open for minutes (`quietSeconds`), so it is dropped too.
 */
function withoutMode(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.conversation)) return raw;
  if (!("mode" in raw.conversation || "idleSeconds" in raw.conversation)) return raw;
  const { mode: _mode, idleSeconds: _idle, ...rest } = raw.conversation;
  return { ...raw, conversation: rest };
}

/**
 * `agent.maxRunsPerDay` capped every run, so a busy day of talking ran out by evening. Only runs
 * nobody asked for are limited now, by the hour (`maxUnaskedRunsPerHour`), so it is dropped.
 */
function withoutDailyCap(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.agent) || !("maxRunsPerDay" in raw.agent)) return raw;
  const { maxRunsPerDay: _cap, ...agent } = raw.agent;
  return { ...raw, agent };
}

/**
 * Before places, `devices.speaker` and `devices.camera` named the speaker and camera for
 * events without a device. They become the one place's picks.
 */
function withPlaces(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const { devices, ...root } = raw;
  if (root.places !== undefined || typeof devices !== "object" || devices === null) return root;
  const old = recordOrEmpty(devices);
  const home: Record<string, unknown> = { devices: "all", folders: "all" };
  for (const role of ["speaker", "camera"] as const) {
    const picked = old[role];
    if (typeof picked === "string" && picked !== "") home[role] = picked;
  }
  return { ...root, places: { home } };
}

export function parseAppConfig(raw: unknown): AppConfig {
  const result = fileSchema.safeParse(withPlaces(withoutDailyCap(withoutMode(raw ?? {}))));
  const added = addedDevicesSchema.safeParse(recordOrEmpty(raw));
  const issues = [...(result.error?.issues ?? []), ...(added.error?.issues ?? [])];
  if (!result.success || !added.success) {
    throw new ConfigError(`config.json has problems:\n${z.prettifyError(new z.ZodError(issues))}`);
  }
  const {
    default: agent,
    maxUnaskedRunsPerHour,
    conversationTools,
    custom,
    leftOut,
    ...sections
  } = result.data.agent;
  return {
    agent: {
      default: agent,
      maxUnaskedRunsPerHour,
      conversationTools,
      custom,
      leftOut,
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
    addedDevices: added.data,
    castSpeakers: result.data.castSpeakers,
    findSpeakers: result.data.findSpeakers,
    findCameras: result.data.findCameras,
    sounds: result.data.sounds,
  };
}

async function writeConfigFile(path: string, config: unknown): Promise<void> {
  // A setting can be saved before setup ever made Varys's folder, e.g. `varys use mic auto`.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** Changes still being saved, by config file: each waits for the one before. */
const configSaves = new Map<string, Promise<unknown>>();

/**
 * The one way config.json is changed: `change` gets the file as it is now and returns the whole
 * file as it should be, or undefined to leave it alone; it throws to stop without writing.
 * Changes wait for the one before, so two at once, e.g. an agent picking a camera and a
 * microphone together, never write over each other.
 */
function changeConfig(
  path: string,
  change: (root: Record<string, unknown>) => Record<string, unknown> | undefined,
): Promise<void> {
  const saved = (configSaves.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const next = change(await readConfigFile(path));
      if (next !== undefined) await writeConfigFile(path, next);
    });
  configSaves.set(path, saved);
  return saved;
}

/** The same name, as far as picking a device by its name goes: "Front door" is "front-door". */
function sameName(left: unknown, right: string): boolean {
  return typeof left === "string" && deviceIdFrom("", left) === deviceIdFrom("", right);
}

/** The list a kind of device keeps in config.json, e.g. `cameras`; empty when there is none. */
function addedList(root: Record<string, unknown>, kind: DeviceKind): unknown[] {
  const list = root[kind.key];
  return Array.isArray(list) ? [...list] : [];
}

/** How often a running Varys looks at config.json for the devices it adds (app/added-devices.ts). */
export const ADDED_DEVICES_CHECK_MS = 2000;

/**
 * Adds a device to its kind's list in config.json, or changes the one there of the same name,
 * keeping everything else in the file. Throws a ConfigError saying what is wrong, and writes
 * nothing, when the entry or the file it would make doesn't hold. `restarts`: the one there
 * had other settings, so a running Varys starts it over once it reads the file; until then the
 * old one may still be on.
 */
export async function saveAddedDevice(
  path: string,
  kind: DeviceKind,
  entry: unknown,
): Promise<{ entry: DeviceEntry; changed: boolean; restarts: boolean }> {
  const parsed = kind.entry.safeParse(entry);
  if (!parsed.success) {
    throw new ConfigError(`That ${kind.noun} has problems:\n${z.prettifyError(parsed.error)}`);
  }
  let changed = false;
  let restarts = false;
  await changeConfig(path, (root) => {
    const list = addedList(root, kind);
    const at = list.findIndex((other) => isRecord(other) && sameName(other.name, parsed.data.name));
    changed = at >= 0;
    restarts = changed && JSON.stringify(list[at]) !== JSON.stringify(parsed.data);
    if (changed) list[at] = parsed.data;
    else list.push(parsed.data);
    const next = { ...root, [kind.key]: list };
    parseAppConfig(next);
    return next;
  });
  return { entry: parsed.data, changed, restarts };
}

/**
 * Takes the device of this name out of config.json, whatever its kind, keeping everything else
 * in the file. Resolves with its name and kind as the file had them, or undefined when the file
 * adds no device of that name.
 */
export async function removeAddedDevice(
  path: string,
  name: string,
): Promise<{ name: string; kind: DeviceKind } | undefined> {
  let removed: { name: string; kind: DeviceKind } | undefined;
  await changeConfig(path, (root) => {
    for (const kind of deviceKinds) {
      const list = addedList(root, kind);
      const found = list.find((entry) => isRecord(entry) && sameName(entry.name, name));
      if (!isRecord(found) || typeof found.name !== "string") continue;
      removed = { name: found.name, kind };
      return { ...root, [kind.key]: list.filter((entry) => entry !== found) };
    }
    return undefined;
  });
  return removed;
}

/**
 * Keeps the device picked for a role in a place, or removes the pick for automatic. Writes an
 * old `devices` section as places first, so nothing else in the file changes.
 */
export function savePlaceChoice(
  path: string,
  place: string,
  role: Role,
  device: string | undefined,
): Promise<void> {
  return changeConfig(path, (file) => {
    const root = recordOrEmpty(withPlaces(file));
    const places = placesConfigSchema.parse(root.places);
    const current: Record<string, unknown> = {
      ...(places[place] ?? { devices: "all", folders: "all" }),
    };
    if (device === undefined) delete current[role];
    else current[role] = device;
    const ordered = Object.fromEntries(
      Object.entries(current).sort(([left], [right]) => order(left) - order(right)),
    );
    return { ...root, places: { ...places, [place]: ordered } };
  });
}

/**
 * Keeps what Varys learned about devices config.json adds under `key`, e.g. a camera's ONVIF id
 * and the new address of one that moved, in each one's entry. Leaves the file alone when there
 * is nothing to change, or when the change wouldn't make a valid file.
 */
function keepAddedNews(
  path: string,
  key: "cameras" | "satellites",
  news: readonly { name: string; changes: Record<string, string | undefined> }[],
): Promise<void> {
  return changeConfig(path, (root) => {
    const list = Array.isArray(root[key]) ? [...(root[key] as unknown[])] : [];
    let changed = false;
    for (const each of news) {
      const at = list.findIndex((entry) => isRecord(entry) && sameName(entry.name, each.name));
      const entry = list[at];
      if (!isRecord(entry)) continue;
      const next = { ...entry };
      for (const [field, value] of Object.entries(each.changes)) {
        if (value !== undefined) next[field] = value;
      }
      if (JSON.stringify(next) === JSON.stringify(entry)) continue;
      list[at] = next;
      changed = true;
    }
    if (!changed) return undefined;
    const next = { ...root, [key]: list };
    try {
      parseAppConfig(next);
    } catch {
      return undefined;
    }
    return next;
  });
}

/** Keeps the ONVIF id and the new address Varys learned for cameras config.json adds. */
export function keepCameraNews(
  path: string,
  news: readonly { name: string; id?: string; url?: string }[],
): Promise<void> {
  return keepAddedNews(
    path,
    "cameras",
    news.map(({ name, id, url }) => ({ name, changes: { url, id } })),
  );
}

/** Keeps the announced name and the new address Varys learned for satellites config.json adds. */
export function keepSatelliteNews(
  path: string,
  news: readonly { name: string; id?: string; address?: string }[],
): Promise<void> {
  return keepAddedNews(
    path,
    "satellites",
    news.map(({ name, id, address }) => ({ name, changes: { address, id } })),
  );
}

/**
 * Keeps what Varys learned about a Cast speaker: its Cast id and its name now in its
 * `castSpeakers` entry, and its device id wherever a place named it by its old name or old
 * device id, so a speaker renamed in the Google Home app stays the place's. Leaves the file
 * alone when there is nothing to change, or when the change wouldn't make a valid file.
 */
export function keepCastSpeaker(path: string, news: CastSpeakerNews): Promise<void> {
  const before = [news.before.name, news.name];
  const named = (ref: unknown) =>
    typeof ref === "string" &&
    ref !== news.deviceId &&
    (ref === news.before.deviceId ||
      ref === castSpeakerDeviceId({ name: news.before.name }) ||
      before.some((name) => sameName(ref, name)));
  return changeConfig(path, (file) => {
    let changed = false;
    const root = { ...file };
    if (news.listed && Array.isArray(root.castSpeakers)) {
      root.castSpeakers = root.castSpeakers.map((entry: unknown) => {
        if (!isRecord(entry)) return entry;
        const same =
          entry.id === news.id ||
          (entry.id === undefined &&
            (entry.address === undefined
              ? named(entry.name)
              : entry.address === news.before.address));
        // A speaker given by address keeps one: the address it is at now.
        const address =
          entry.address === undefined || news.address === undefined
            ? {}
            : { address: news.address };
        const next = { ...entry, name: news.name, id: news.id, ...address };
        if (!same || JSON.stringify(next) === JSON.stringify(entry)) return entry;
        changed = true;
        return next;
      });
    }
    if (isRecord(root.places)) {
      root.places = Object.fromEntries(
        Object.entries(root.places).map(([id, place]) => {
          if (!isRecord(place)) return [id, place];
          const next: Record<string, unknown> = { ...place };
          for (const role of roles) {
            if (named(next[role])) {
              next[role] = news.deviceId;
              changed = true;
            }
          }
          if (Array.isArray(next.devices)) {
            next.devices = next.devices.map((ref: unknown) => {
              if (!named(ref)) return ref;
              changed = true;
              return news.deviceId;
            });
          }
          return [id, next];
        }),
      );
    }
    if (!changed) return undefined;
    try {
      parseAppConfig(root);
    } catch {
      return undefined;
    }
    return root;
  });
}

/** How Varys hears and speaks, by provider name, as `voice.speechToText` and `voice.textToSpeech` say. */
export interface VoicePick {
  speechToText: string;
  textToSpeech: string;
}

/**
 * Saves how Varys hears and speaks, and any keys given by service (`{ elevenlabs: "…" }` becomes
 * `elevenlabs.apiKey`), keeping every other setting, the providers' own settings too.
 */
export function saveVoicePick(
  path: string,
  pick: VoicePick,
  keys: Readonly<Record<string, string>> = {},
): Promise<void> {
  return changeConfig(path, (root) => {
    const voice = recordOrEmpty(root.voice);
    const part = (key: string) => recordOrEmpty(voice[key]);
    const next: Record<string, unknown> = {
      ...root,
      voice: {
        ...voice,
        textToSpeech: { ...part("textToSpeech"), provider: pick.textToSpeech },
        speechToText: { ...part("speechToText"), provider: pick.speechToText },
      },
    };
    for (const [service, apiKey] of Object.entries(keys)) {
      next[service] = { ...recordOrEmpty(root[service]), apiKey };
    }
    return next;
  });
}

/** Keeps the agent Varys starts itself, by its id ("none" for none), and the rest of the file. */
export function saveDefaultAgent(path: string, agent: string): Promise<void> {
  return changeConfig(path, (root) => ({
    ...root,
    agent: { ...recordOrEmpty(root.agent), default: agent },
  }));
}

/** Keeps one setting of the conversation section, and everything else in the file. */
function saveConversationSetting(
  path: string,
  key: keyof ConversationConfig,
  value: unknown,
): Promise<void> {
  return changeConfig(path, (root) => ({
    ...root,
    conversation: { ...recordOrEmpty(root.conversation), [key]: value },
  }));
}

/** Keeps what the live voice calls the user. */
export function saveUserName(path: string, name: string): Promise<void> {
  return saveConversationSetting(path, "userName", name);
}

/** Keeps whether Varys asks out loud before a chat does something risky. */
export function saveSpokenApprovals(path: string, on: boolean): Promise<void> {
  return saveConversationSetting(path, "spokenApprovals", on);
}

/** The user's agents that don't get Varys; none when config.json can't be read. */
export async function leftOutAgents(path: string): Promise<ConnectableAgent[]> {
  try {
    return parseAppConfig(await readConfigFile(path)).agent.leftOut;
  } catch {
    return [];
  }
}

/** Keeps which of the user's agents don't get Varys; none takes the setting out. */
export function saveLeftOutAgents(
  path: string,
  leftOut: readonly ConnectableAgent[],
): Promise<void> {
  return changeConfig(path, (root) => {
    const { leftOut: _old, ...agent } = recordOrEmpty(root.agent);
    return { ...root, agent: leftOut.length === 0 ? agent : { ...agent, leftOut: [...leftOut] } };
  });
}

const keyOrder = ["devices", "folders", ...roles];
function order(key: string): number {
  const index = keyOrder.indexOf(key);
  return index === -1 ? keyOrder.length : index;
}

/**
 * config.json as written, or `{}` when there is none yet. Throws a {@link ConfigError} when it
 * isn't JSON or doesn't hold one JSON object.
 */
export async function readConfigFile(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readEditedFile(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {};
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(jsonMistakeWords(path, text, errorMessage(error)));
  }
  if (!isRecord(parsed)) {
    const found =
      parsed === null
        ? "null"
        : Array.isArray(parsed)
          ? "a list"
          : typeof parsed === "string"
            ? "text"
            : `a ${typeof parsed}`;
    throw new ConfigError(`config.json must hold one JSON object, { … }, not ${found}.`);
  }
  return parsed;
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

/**
 * The config `varys setup` writes. OpenAI voices are the default because they sound best; local
 * mode runs speech recognition and synthesis on this computer instead. With OpenAI voices it
 * includes an empty `openai.apiKey` so the user can see where their key goes; with a key, the
 * live voice hears conversations.
 */
export function defaultConfig(mode: SpeechMode, agent: string): Record<string, unknown> {
  return {
    ...(mode === "openai" ? { openai: { apiKey: "" } } : {}),
    agent: { default: agent },
    voice: {
      textToSpeech: { provider: mode === "local" ? "kokoro" : "openai" },
      speechToText: { provider: mode === "local" ? "parakeet" : "openai" },
    },
    vision: { detector: { provider: "rf-detr-nano" } },
  };
}

/** Where the last config.json that worked is kept, beside it. */
export function lastGoodConfigPath(path: string): string {
  return join(dirname(path), "config.last-good.json");
}

/** config.json as Varys runs on it, and the mistake that made it fall back, if one did. */
export interface LoadedConfig {
  raw: Record<string, unknown>;
  config: AppConfig;
  /** What is wrong with config.json, when Varys runs on the last copy that worked instead. */
  mistake?: string;
}

/**
 * Reads config.json, keeping a copy of it once it works. When it has a mistake, e.g. an edit by
 * hand or by an agent that left a comma out, Varys runs on the last copy that worked instead of
 * not running at all, and says what is wrong. Home Assistant does the like: a configuration
 * that doesn't check out is refused, and the one that worked goes on running. Throws only when
 * there is no copy that worked to fall back on.
 */
export async function loadConfig(path: string): Promise<LoadedConfig> {
  const keep = lastGoodConfigPath(path);
  try {
    const raw = await readConfigFile(path);
    const config = parseAppConfig(raw);
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    const kept = await readFile(keep, "utf8").catch(() => undefined);
    if (kept !== text) await writePrivateFile(keep, text).catch(() => {});
    return { raw, config };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const raw = await readConfigFile(keep).catch(() => undefined);
    if (raw === undefined || Object.keys(raw).length === 0) throw error;
    let config: AppConfig;
    try {
      config = parseAppConfig(raw);
    } catch {
      throw error;
    }
    return { raw, config, mistake: error.message };
  }
}
