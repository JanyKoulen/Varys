import * as z from "zod/mini";

// The messages between the console page (src/console/page) and Varys, as zod schemas, and how the
// page proves it is the console: a key in the console's link, carried as a WebSocket subprotocol.
// It is browser-safe, so both the page and the server import it.

/** The query parameter of the console's link that carries its key (server/console-key.ts). */
export const CONSOLE_KEY_PARAM = "key";

/** What a console key looks like: 128 random bits, base64url, or a longer one of the same kind. */
export const CONSOLE_KEY_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * What a link picks up when it is copied out of a terminal over more than one line: spaces and
 * the lines of the box around it. A key never holds any of them.
 */
const STRAY = /[\s|─-╿]/gu;

/**
 * The key in a console link's query, even when copying the link brought spaces or a box's lines
 * along with it, and the query without it. Undefined when the query has no key; `key` is undefined
 * when it has one that isn't a console key.
 */
export function keyInQuery(search: string): { key: string | undefined; rest: string } | undefined {
  const params = new URLSearchParams(search);
  let found: string | undefined;
  for (const [name, value] of [...params]) {
    if (name.replace(STRAY, "") !== CONSOLE_KEY_PARAM) continue;
    found ??= value.replace(STRAY, "");
    params.delete(name);
  }
  if (found === undefined) return undefined;
  const rest = params.toString();
  return {
    key: CONSOLE_KEY_PATTERN.test(found) ? found : undefined,
    rest: rest === "" ? "" : `?${rest}`,
  };
}

/** The WebSocket subprotocol the console page asks for and Varys picks. */
export const CONSOLE_PROTOCOL = "varys";

const KEY_PROTOCOL_PREFIX = "varys-key.";

/**
 * The subprotocols the console page's sockets ask for: Varys's own, and the key as a second one.
 * A browser can't put any other header on a WebSocket, and a cookie would also reach every other
 * server on localhost, whatever its port; the page keeps the key in its own storage instead,
 * which only pages from Varys's own port can read.
 */
export function consoleProtocols(key: string): string[] {
  return [CONSOLE_PROTOCOL, `${KEY_PROTOCOL_PREFIX}${key}`];
}

/** The key in a socket's `Sec-WebSocket-Protocol` header, if it carries one. */
export function keyInProtocols(header: string | undefined): string | undefined {
  for (const protocol of (header ?? "").split(",")) {
    const trimmed = protocol.trim();
    if (trimmed.startsWith(KEY_PROTOCOL_PREFIX)) return trimmed.slice(KEY_PROTOCOL_PREFIX.length);
  }
  return undefined;
}

/** Messages the console page sends to the server. */
export const consoleClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("refresh") }),
  z.object({ type: z.literal("create-pairing") }),
  z.object({
    type: z.literal("revoke"),
    deviceId: z.string().check(z.minLength(1), z.maxLength(100)),
  }),
  /** Starts or stops the small picture of what Varys sees. */
  z.object({ type: z.literal("eye"), on: z.boolean() }),
  /** Picks the device for a role in a place; no device means Varys picks one. */
  z.object({
    type: z.literal("use"),
    place: z.string().check(z.minLength(1), z.maxLength(64)),
    role: z.enum(["microphone", "camera", "speaker"]),
    deviceId: z.exactOptional(z.string().check(z.minLength(1), z.maxLength(100))),
  }),
]);
export type ConsoleClientMessage = z.infer<typeof consoleClientMessage>;

const consoleDevice = z.object({
  id: z.string(),
  name: z.string(),
  pairedAt: z.string(),
  lastSeenAt: z.exactOptional(z.string()),
  connected: z.boolean(),
  /** The device is streaming its camera right now. */
  camera: z.boolean(),
  /** The device is streaming its microphone right now. */
  microphone: z.boolean(),
});
export type ConsoleDevice = z.infer<typeof consoleDevice>;

const roleDevice = z.object({ id: z.string(), name: z.string() });
const perRole = <T extends z.ZodMiniType>(schema: T) =>
  z.object({ microphone: schema, camera: schema, speaker: schema });

/** A place and the device that hears, sees and speaks for it. */
const consolePlace = z.object({
  id: z.string(),
  name: z.string(),
  /** The device picked for each role, as config.json names it; missing means automatic. */
  chosen: perRole(z.exactOptional(z.string())),
  /** The device each role uses right now. */
  using: perRole(z.exactOptional(roleDevice)),
  /** Connected devices that could take each role. */
  options: perRole(z.array(roleDevice)),
  /** The chosen speaker while it plays something else and Varys speaks from another. */
  playing: z.exactOptional(roleDevice),
});
export type ConsolePlace = z.infer<typeof consolePlace>;

/** What a timeline entry is about: something heard, seen, done by an agent, or said. */
const timelineKind = z.enum(["heard", "seen", "done", "said"]);
export type TimelineKind = z.infer<typeof timelineKind>;

const activityEntry = z.object({
  at: z.string(),
  text: z.string(),
  kind: z.exactOptional(timelineKind),
  /** A command that reopens the agent session this entry is about. */
  resume: z.exactOptional(z.string()),
});
export type ActivityEntry = z.infer<typeof activityEntry>;

const agentUsage = z.object({
  agent: z.string(),
  runs: z.number(),
  inputTokens: z.number(),
  cachedTokens: z.number(),
  outputTokens: z.number(),
});
export type AgentUsage = z.infer<typeof agentUsage>;

/** Token use on one local day, e.g. "2026-10-21". */
const usageDay = z.object({ date: z.string(), agents: z.array(agentUsage) });
export type UsageDay = z.infer<typeof usageDay>;

/** What the voice is doing right now, as the terminal view says it. */
const liveVoice = z.enum(["no mic", "ready", "listening", "working", "asking", "speaking"]);
export type LiveVoice = z.infer<typeof liveVoice>;

/** What the console's live panel draws: the voice, and how loud the microphone is. */
const liveState = z.object({
  voice: liveVoice,
  /** The microphone's level over the last moments, oldest first, each 0 to 1. */
  levels: z.array(z.number()),
  /** What Varys said last, shown while it speaks. */
  said: z.exactOptional(z.string()),
  /** The agents Varys is working with, most recent first. */
  agents: z.exactOptional(
    z.array(
      z.object({
        name: z.string(),
        /** working, waiting, approval or idle; unset for a run Varys started. */
        state: z.exactOptional(z.string()),
      }),
    ),
  ),
  /** Messages that just went out to an agent, or came back from one. */
  moves: z.exactOptional(
    z.array(z.object({ at: z.number(), agent: z.string(), way: z.enum(["out", "back"]) })),
  ),
});
export type LiveState = z.infer<typeof liveState>;

/** A small picture of what the place's camera sees, with the faces and sounds Varys found. */
const eyeState = z.object({
  camera: z.string(),
  /** A small JPEG, as a data URL. */
  image: z.string(),
  faces: z.array(
    z.object({
      x: z.number(),
      y: z.number(),
      width: z.number(),
      height: z.number(),
      /** Varys recognizes it as the user's face. */
      you: z.boolean(),
    }),
  ),
  /** Whether Varys knows the user's face yet, so it can tell others apart. */
  knowsYou: z.boolean(),
  /** What the microphone hears, most likely first. */
  hears: z.array(z.string()),
  at: z.number(),
});
export type EyeState = z.infer<typeof eyeState>;

/** Messages the server sends to the console page. */
export const consoleServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("status"),
    /** Addresses where phones on the same network can reach the sensor page. */
    sensorUrls: z.array(z.string()),
  }),
  z.object({ type: z.literal("devices"), devices: z.array(consoleDevice) }),
  z.object({ type: z.literal("places"), places: z.array(consolePlace) }),
  z.object({
    type: z.literal("pairing"),
    /** One link per network address; each carries the same one-time token. */
    links: z.array(z.string()),
    expiresAt: z.number(),
  }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({
    type: z.literal("activity"),
    /** Recent things Varys noticed or did, oldest first. */
    entries: z.array(activityEntry),
  }),
  z.object({ type: z.literal("live"), live: liveState }),
  /** No eye means no camera is on in the place. */
  z.object({ type: z.literal("eye"), eye: z.exactOptional(eyeState) }),
  z.object({
    type: z.literal("usage"),
    /** Tokens used by agent runs Varys started, newest day first. */
    days: z.array(usageDay),
  }),
]);
export type ConsoleServerMessage = z.infer<typeof consoleServerMessage>;
