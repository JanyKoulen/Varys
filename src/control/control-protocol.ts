import { join } from "node:path";
import { z } from "zod";
import { retryFileName, type VarysPaths } from "../core/paths.js";
import { personNameSchema } from "../core/people.js";
import { maxLookBackMinutes } from "../senses/moment.js";
import { screenStepSchema } from "../sensors/screen-control.js";

// The contract between the running Varys and the programs that reach it: every request and response
// of the control endpoint, as zod schemas. The command line, the MCP server and the endpoint all
// import it, so a change here is a change to all three.

/**
 * The running Varys process listens on 127.0.0.1 for the `varys` CLI and MCP server. It writes
 * its port and a random token to this file (mode 600), so other users, other machines and web
 * pages can't make it speak.
 */
export function controlFilePath(paths: Pick<VarysPaths, "home">): string {
  return join(paths.home, "control.json");
}

export { maxLookBackMinutes, retryFileName };

/** Where Varys marks that a spoken yes waits for its retry (see `retryFileName`). */
export function retryFilePath(paths: Pick<VarysPaths, "home">): string {
  return join(paths.home, retryFileName);
}

export const controlInfoSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(32),
});

export type ControlInfo = z.infer<typeof controlInfoSchema>;

const deviceId = z.string().min(1).max(128).optional();
/** The agent session making a request, so "tell the same agent" can find it again. */
const agentInfoSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
});
const agent = agentInfoSchema.optional();

export const sayRequestSchema = z.object({
  text: z.string().min(1).max(2000),
  deviceId,
  agent,
  /** From an agent: a reply now, an update at the next pause, or news kept until asked. */
  urgency: z.enum(["reply", "update", "fyi"]).optional(),
});
/**
 * What became of an agent's line, when it wasn't said at once: it waits until Varys is done
 * talking with the user, for the next pause, for someone to come back into view, for the user
 * to check on the agents, or for them to next walk in. Left out when said.
 */
export const sayResponseSchema = z.object({
  held: z.enum(["busy", "pause", "away", "asked", "back"]).optional(),
});
export const lookRequestSchema = z.object({
  deviceId,
  /** A full-quality still, shown and not saved, for small text such as a letter's. */
  sharp: z.boolean().optional(),
  /** The frame from when the user last spoke to Varys there, kept for a minute. */
  spoke: z.boolean().optional(),
});
/** The response header with what to know about a look's picture, URI-encoded. */
export const lookNoteHeader = "x-varys-note";
/** One full-quality photo, saved as a file. */
export const photoResponseSchema = z.object({
  path: z.string(),
  width: z.number().int().min(0),
  height: z.number().int().min(0),
  /** A smaller copy to look at: a JPEG, base64. */
  preview: z.string(),
  /** Why the camera's live frame was saved instead of a photo. */
  instead: z.string().optional(),
});
export const askRequestSchema = z.object({
  question: z.string().min(1).max(500),
  deviceId,
  /** Who is asking, e.g. "Claude", so the user knows whom they're answering. */
  from: z.string().min(1).max(80).optional(),
  /** Read word for word, e.g. a permission question, never rephrased by a live model. */
  exact: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).default(60_000),
  agent,
});
/** Which agent a session runs, by its id, e.g. "claude-code". */
const agentIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "agent ids are lowercase letters, digits and dashes");
const harness = agentIdSchema.optional();
/** A session asks to use a tool: Varys asks the user out loud. */
export const approveRequestSchema = z.object({
  toolName: z.string().min(1).max(200),
  toolInput: z.record(z.string(), z.unknown()).default({}),
  sessionId: z.string().min(1).max(200).optional(),
  folder: z.string().min(1).max(1024).optional(),
  /** The id of a run Varys started itself (its VARYS_RUN). */
  run: z.string().min(1).max(200).optional(),
  /** Auto mode already stopped the step, for this reason; a yes lets Claude try it again. */
  stopped: z.string().max(4000).optional(),
  /**
   * The hard-to-undo programs a Bash command runs, e.g. "rm", found in the whole command: a long
   * one reaches Varys cut short.
   */
  programs: z.array(z.string().min(1).max(40)).max(3).optional(),
  /** The agent asking, e.g. "codex", for a session Varys doesn't know yet; Claude Code when unset. */
  harness,
});
/** A session is about to use a tool: is it a stopped step the user then allowed out loud? */
export const allowedRequestSchema = z.object({
  sessionId: z.string().min(1).max(200),
  toolName: z.string().min(1).max(200),
  toolInput: z.record(z.string(), z.unknown()).default({}),
});
export const allowedResponseSchema = z.object({ allowed: z.boolean() });
export const approveResponseSchema = z.object({
  decision: z.enum(["allow", "deny", "unclear"]),
  answer: z.string(),
});
export const tellRequestSchema = z.object({
  /** May be empty with `talk`. */
  text: z.string().max(4000),
  /** Which session, e.g. "my-app". */
  to: z.string().min(1).max(80).optional(),
  /** What the user says next goes straight to that session too, until "back to Varys". */
  talk: z.boolean().optional(),
  /** The id of the run of Varys's own that passes it on (its VARYS_RUN); none for the user. */
  run: z.string().min(1).max(200).optional(),
});
/** What happened, in a sentence for the user, e.g. "Told my-app." */
export const tellResponseSchema = z.object({ result: z.string() });
const folder = z.string().min(1).max(1024).optional();
const harnessPid = z.number().int().positive().optional();
export const checkInRequestSchema = z.object({
  agent: agentInfoSchema,
  folder,
  harnessPid,
  /** Which agent the session runs, from the process the MCP server found. */
  harness,
  name: z.string().min(1).max(80).optional(),
  role: z.string().min(1).max(200).optional(),
});
export const checkInResponseSchema = z.object({ name: z.string() });
/** A session ended: by its id from the MCP server, or by its hook's origin. */
export const checkOutRequestSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  folder,
  harnessPid,
});
const agentStateSchema = z.enum(["working", "waiting", "approval", "idle", "ended"]);
export const statusRequestSchema = z.object({
  sessionId: z.string().min(1).max(200).optional(),
  folder,
  harnessPid,
  state: agentStateSchema.exclude(["ended"]),
  /** The hook event, e.g. "Stop". */
  event: z.string().min(1).max(64).optional(),
  note: z.string().min(1).max(200).optional(),
  /** While it needs the user: what for. */
  needs: z.enum(["permission", "answer"]).optional(),
  /** It stopped on an error. */
  failed: z.boolean().optional(),
  task: z.string().min(1).max(4000).optional(),
  /** At the end of a turn, its last message, said when it answers the user. */
  reply: z.string().min(1).max(4000).optional(),
  harness,
  /** Where the session takes messages, from its hooks' environment, when its agent has one. */
  socket: z.string().min(1).max(1024).optional(),
  /** Its title in the agent's list of chats and the Claude app, e.g. "Garden plans". */
  title: z.string().min(1).max(200).optional(),
  /**
   * At the end of a turn: the agent can be handed its turn back once with a note (Claude Code's
   * Stop hook), to tell the user itself when they didn't see the turn end.
   */
  handsBack: z.boolean().optional(),
  /** At the end of a turn that went on because a Stop hook handed it back. */
  handedBack: z.boolean().optional(),
});
/** What Varys answers a hook's report: a note handing the turn back, at the end of one. */
export const statusResponseSchema = z.object({
  handBack: z.string().min(1).max(2000).optional(),
});
/** With `withinMs`: every session active that recently, ended ones too, newest first. */
export const agentsRequestSchema = z.object({
  withinMs: z.number().int().positive().optional(),
});
export const agentsResponseSchema = z.object({
  agents: z.array(
    agentInfoSchema.extend({
      role: z.string().optional(),
      folder: z.string().optional(),
      state: agentStateSchema.optional(),
      note: z.string().optional(),
      sessionId: z.string().optional(),
      harness,
      socket: z.string().optional(),
      /** Milliseconds since the epoch. */
      lastActive: z.number(),
    }),
  ),
});
export const renameRequestSchema = z.object({
  agent: z.string().min(1).max(80),
  name: z.string().min(1).max(80),
});
export const renameResponseSchema = z.object({ renamed: z.string().optional() });
export const notifyRequestSchema = z.object({
  source: z.string().min(1).max(64),
  message: z.string().min(1).max(4000),
});
export const emitRequestSchema = z.object({
  name: z.string().min(1).max(64),
  data: z.string().max(2000).optional(),
  source: z.string().min(1).max(80).optional(),
  deviceId,
});
/** The longest action a wait keeps: instructions for one run, not a routine file. */
export const maxActionLength = 1000;
/** The longest action whose message may go out unasked: the user hears all of it first. */
export const maxSendOkActionLength = 300;
/** The most people a message that goes out unasked may go to, and the longest way to name one. */
export const maxSendTo = 5;
export const maxRecipientLength = 120;
/**
 * Why a wait can't ask for its action's message to go out unasked (`sendOk`), or undefined when
 * it can: it needs an action, short enough to read out to the user, and who the message goes to.
 * `names` are the options as the caller knows them, e.g. `--send-ok` on the command line.
 */
export function sendOkProblem(
  action: string | undefined,
  sendTo: readonly string[] | undefined,
  names = { sendOk: "send_ok", action: "action", sendTo: "send_to" },
): string | undefined {
  const length = action?.trim().length ?? 0;
  if (length === 0)
    return `${names.sendOk} goes with an ${names.action}: the one that sends the message.`;
  if (length > maxSendOkActionLength)
    return `With ${names.sendOk}, keep the ${names.action} to a sentence or two (at most ${maxSendOkActionLength} characters): Varys reads it out to the user.`;
  const people = (sendTo ?? []).map((each) => each.trim());
  if (people.length === 0 || people.includes(""))
    return `With ${names.sendOk}, give ${names.sendTo}: who the message goes to, as the send will name them, e.g. "Anna Example <anna@example.com>" or a phone number. A send to anyone else is asked out loud.`;
  if (people.length > maxSendTo || people.some((each) => each.length > maxRecipientLength))
    return `With ${names.sendOk}, ${names.sendTo} takes at most ${maxSendTo} people, each in at most ${maxRecipientLength} characters.`;
  return undefined;
}
/**
 * Wait once for an event, then say a line, tell the session that asked and run what it was asked
 * to do then.
 */
export const whenRequestSchema = z.object({
  event: z.string().min(1).max(64),
  /** Something to see, in words: Varys asks the agent about the place's camera when it changes. */
  see: z.string().min(1).max(200).optional(),
  place: z.string().min(1).max(64).optional(),
  say: z.string().min(1).max(300).optional(),
  action: z.string().trim().min(1).max(maxActionLength).optional(),
  /**
   * With `action`: Varys asks the user out loud now whether the message it sends may go out then
   * without asking again. Only their clear yes marks the wait `sendOk`.
   */
  sendOk: z.boolean().optional(),
  /** With `sendOk`: who the message goes to, e.g. "Anna Example <anna@example.com>". */
  sendTo: z
    .array(z.string().trim().min(1).max(maxRecipientLength))
    .min(1)
    .max(maxSendTo)
    .optional(),
  withinMs: z
    .number()
    .int()
    .min(60_000)
    .max(24 * 3_600_000)
    .optional(),
  agent,
  /** Who asked, for the log, e.g. "Claude". */
  by: z.string().min(1).max(80).optional(),
});
export const watchSchema = z.object({
  id: z.string(),
  event: z.string(),
  lookout: z.string().optional(),
  near: z.array(z.string()).optional(),
  see: z.string().optional(),
  place: z.string().optional(),
  say: z.string().optional(),
  action: z.string().optional(),
  /** The user said yes out loud to the action's one message going out without asking again. */
  sendOk: z.literal(true).optional(),
  /** Who that message may go to: a send to anyone else is asked. */
  sendTo: z.array(z.string()).optional(),
  agent: agentInfoSchema.optional(),
  by: z.string(),
  until: z.number(),
});
export const whenResponseSchema = z.object({ watch: watchSchema });
/** Stop waiting for an event, e.g. after "never mind the doorbell". */
export const cancelWhenRequestSchema = z.object({ event: z.string().min(1).max(64) });
export const cancelWhenResponseSchema = z.object({ stopped: z.array(watchSchema) });
/** The live picture of the moment, in one place or every place, looking back `minutes`. */
export const nowRequestSchema = z.object({
  place: z.string().min(1).max(64).optional(),
  minutes: z.number().int().min(1).max(maxLookBackMinutes).optional(),
  /** The session asking, by its id in Varys's list: left out of the other sessions. */
  caller: z.string().min(1).max(128).optional(),
});
export const nowResponseSchema = z.object({ text: z.string() });
/** The most a watch may last, and key frames it may send back. */
export const maxObserveSeconds = 600;
export const maxKeyFrames = 8;
/** Watch a place, or this computer's screen, for a while, then say what happened, with a few key frames. */
export const observeRequestSchema = z.object({
  place: z.string().min(1).max(64).optional(),
  screen: z.boolean().optional(),
  seconds: z.number().int().min(5).max(maxObserveSeconds),
  frames: z.number().int().min(0).max(maxKeyFrames).default(4),
});
export const observeResponseSchema = z.object({
  text: z.string(),
  frames: z.array(
    z.object({
      at: z.number(),
      note: z.string(),
      /** The JPEG, base64. */
      image: z.string(),
    }),
  ),
});
export const watchesResponseSchema = z.object({ watches: z.array(watchSchema) });
/** What each device's sensors are sending right now; for `varys doctor`. */
export const sensorsResponseSchema = z.object({
  devices: z.array(
    z.object({
      name: z.string(),
      connected: z.boolean(),
      camera: z.boolean(),
      microphone: z.boolean(),
    }),
  ),
});
const role = z.enum(["microphone", "camera", "speaker"]);
/** Picks the device for a role; no device means automatic. */
export const useRequestSchema = z.object({
  role,
  device: z.string().min(1).max(128).optional(),
  place: z.string().min(1).max(64).optional(),
});
const roleDevice = z.object({
  id: z.string(),
  name: z.string(),
  /** Varys found it on the network by itself, rather than the user adding or pairing it. */
  found: z.boolean().optional(),
  /** What it is, when it says: "TV", "Google Home Mini". */
  model: z.string().max(80).optional(),
});
export const useResponseSchema = z.object({
  place: z.string(),
  device: roleDevice.optional(),
  ready: z.boolean(),
});
/**
 * Says a speaker is one others in the home use too, such as the family's TV, or the user's own:
 * Varys speaks from a shared one only beside the user, or once they pick it.
 */
export const shareRequestSchema = z.object({
  device: z.string().min(1).max(128),
  shared: z.boolean(),
});
export const shareResponseSchema = z.object({ device: roleDevice, shared: z.boolean() });
const perRole = <T extends z.ZodType>(schema: T) =>
  z.object({ microphone: schema, camera: schema, speaker: schema }).partial();
/**
 * A device Varys found on the network that it can't use until the user adds it, such as a camera
 * that needs its password.
 */
const nearbyDeviceSchema = z.object({
  id: z.string(),
  kind: z.enum(["camera"]),
  name: z.string(),
  model: z.string().max(80).optional(),
  /** Its address on the network, e.g. 192.168.1.40. */
  address: z.string(),
});
export const nearbyResponseSchema = z.object({ devices: z.array(nearbyDeviceSchema) });
export const placesResponseSchema = z.object({
  places: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      chosen: perRole(z.string()),
      using: perRole(roleDevice),
      options: z.object({
        microphone: z.array(roleDevice),
        camera: z.array(roleDevice),
        speaker: z.array(roleDevice),
      }),
      /** The chosen speaker while it plays something else and Varys speaks from another. */
      playing: roleDevice.optional(),
      /** The ids of its speakers others use too. */
      shared: z.array(z.string()).optional(),
    }),
  ),
});
/**
 * One-time links a phone opens to pair, as the console's QR code has, and the code in them on
 * its own, for a device without a browser.
 */
export const pairResponseSchema = z.object({
  links: z.array(z.string()),
  expiresAt: z.number(),
  code: z.string().optional(),
});
/** Varys's own Claude hands a request about a project on to that project's folder. */
export const handOffRequestSchema = z.object({
  project: z.string().min(1).max(200),
  request: z.string().min(1).max(4000),
  /** Into the user's own chat in the project, rather than a new one. */
  sameChat: z.boolean().optional(),
  /** A few words naming a new chat for it, as the agent's list of sessions shows it. */
  name: z.string().min(1).max(80).optional(),
});
export const handOffResponseSchema = z.object({ text: z.string() });
/** A request only a chat the user drives can do, e.g. with computer use, for a new chat. */
export const openChatRequestSchema = z.object({ request: z.string().min(1).max(4000) });
export const openChatResponseSchema = z.object({ text: z.string() });
/** Moves on this computer's screen an agent asks for, done in order. */
export const screenRequestSchema = z.object({
  steps: z.array(screenStepSchema).min(1).max(20),
  behind: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^-]/, "an app name can't start with a dash")
    .optional()
    .describe("Do the steps in this app, behind the user's window"),
});
export const screenResponseSchema = z.object({ text: z.string() });
/** Words the user typed to Varys, e.g. in setup, for its own chat to answer. */
export const typedRequestSchema = z.object({ text: z.string().min(1).max(4000) });
export const typedResponseSchema = z.object({ answer: z.string() });
/** What the voice is doing in the place the view shows. */
const voiceStateSchema = z.enum(["no mic", "ready", "listening", "working", "asking", "speaking"]);
const viewSessionSchema = z.object({
  /** Varys's id for the session. */
  id: z.string(),
  /** The harness's own session id, to resume it. */
  sessionId: z.string().optional(),
  name: z.string(),
  folder: z.string().optional(),
  state: agentStateSchema.optional(),
  note: z.string().optional(),
  harness,
  /** Milliseconds since the epoch. */
  lastActive: z.number(),
  /** What it said or did before its note, oldest first, for the picked row's card. */
  steps: z.array(z.string()).optional(),
  /** When it last finished working, so the view can say so for a moment. */
  doneAt: z.number().optional(),
});
const viewTaskSchema = z.object({
  title: z.string(),
  folder: z.string().optional(),
  /** The agent session it runs in, to reopen it. */
  sessionId: z.string().optional(),
  harness,
  state: z.string().optional(),
  note: z.string().optional(),
  since: z.number(),
  at: z.number(),
  steps: z.array(z.string()).optional(),
  doneAt: z.number().optional(),
});
const viewRoutineSchema = z.object({
  name: z.string(),
  /** When it runs, in words, e.g. "when you come in". */
  when: z.string(),
  enabled: z.boolean(),
  lastRun: z.object({ at: z.number(), state: z.string().optional() }).optional(),
  nextRun: z.number().optional(),
});
const viewDeviceSchema = z.object({
  name: z.string(),
  /** Connected and sending: for a microphone or camera, that it is on. */
  on: z.boolean(),
});
const viewPlaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  devices: perRole(viewDeviceSchema),
  /** The name of the chosen speaker while it plays something else and Varys speaks elsewhere. */
  playing: z.string().optional(),
});
/** A small grey picture of what the place's camera sees, row by row, each 0 to 255. */
const viewEyeSchema = z.object({
  camera: z.string(),
  width: z.number().int().min(1).max(200),
  height: z.number().int().min(1).max(200),
  pixels: z.array(z.number().int().min(0).max(255)),
  at: z.number(),
});
/** Everything the terminal view shows, sent again whenever it changes. */
export const viewStateSchema = z.object({
  place: z.object({ id: z.string(), name: z.string() }),
  /** Every place, with its devices. */
  places: z.array(viewPlaceSchema).default([]),
  /** The console, where cameras and microphones are turned on. */
  consoleUrl: z.string().optional(),
  /** Tokens Varys's own runs used today. */
  tokensToday: z.number().optional(),
  eye: viewEyeSchema.optional(),
  voice: voiceStateSchema,
  /** The microphone's level over the last moments, oldest first, each 0 to 1. */
  levels: z.array(z.number().min(0).max(1)),
  /** What the microphone hears right now, most likely first, e.g. `["speech", "music"]`. */
  hears: z.array(z.string().max(60)).max(5).optional(),
  /** When Varys last heard the user without the wake word and stayed quiet, and why. */
  stayedQuiet: z.object({ at: z.number(), why: z.string().max(200) }).optional(),
  devices: perRole(z.string()),
  sessions: z.array(viewSessionSchema),
  tasks: z.array(viewTaskSchema),
  routines: z.array(viewRoutineSchema),
  conversation: z.array(
    z.object({
      at: z.number(),
      who: z.string(),
      text: z.string(),
      kind: z.enum(["said", "sent", "started", "asked"]).optional(),
      to: z.string().optional(),
      folder: z.string().optional(),
      chat: z.string().optional(),
    }),
  ),
  /** The latest log lines, oldest first. */
  log: z.array(z.object({ at: z.string(), text: z.string() })),
  /** What happened today, oldest first, for the day's tape: heard, seen, done or said. */
  today: z
    .array(z.object({ at: z.number(), kind: z.enum(["heard", "seen", "done", "said"]) }))
    .optional(),
});
const lessonKind = z.enum(["voice", "face"]);
/** Learns the user's voice or face now, or the face of someone they name. The answer is one JSON line per update, then the result. */
export const learnRequestSchema = z.object({
  what: lessonKind,
  /** The place's id or name; omitted means where the user last spoke. */
  place: z.string().min(1).max(64).optional(),
  /** Said out loud first, e.g. what to do; omitted means Varys says nothing. */
  say: z.string().min(1).max(300).optional(),
  /** Someone the user names: a face lesson learns their face, not the user's. */
  name: personNameSchema.optional(),
  /** Forgets the face of the person named, rather than learning it. */
  forget: z.boolean().optional(),
});
const lessonUpdateSchema = z.object({
  what: lessonKind,
  samples: z.number().int().min(0),
  needed: z.number().int().min(1),
  started: z.boolean(),
  note: z.string().optional(),
});
const lessonResultSchema = z.object({
  what: lessonKind,
  learned: z.boolean(),
  forgot: z.boolean().optional(),
  samples: z.number().int().min(0),
  needed: z.number().int().min(0),
  text: z.string(),
});
/** One line of `/learn`'s answer. */
export const learnLineSchema = z.union([
  z.object({ update: lessonUpdateSchema }),
  z.object({ result: lessonResultSchema }),
  z.object({ error: z.string() }),
]);
export const askResponseSchema = z.object({ answer: z.string() });
export const errorResponseSchema = z.object({ error: z.string() });

export type SayRequest = z.infer<typeof sayRequestSchema>;
export type SayResponse = z.infer<typeof sayResponseSchema>;
export type LookRequest = z.infer<typeof lookRequestSchema>;
/** A look's picture, and what to know about it, e.g. that it is the live frame. */
export interface Still {
  jpeg: Uint8Array;
  note?: string;
}
export type PhotoResponse = z.infer<typeof photoResponseSchema>;
export type AskRequest = z.input<typeof askRequestSchema>;
export type NotifyRequest = z.infer<typeof notifyRequestSchema>;
export type ApproveRequest = z.input<typeof approveRequestSchema>;
export type ApproveResponse = z.infer<typeof approveResponseSchema>;
export type AllowedRequest = z.input<typeof allowedRequestSchema>;
export type TellRequest = z.infer<typeof tellRequestSchema>;
export type EmitRequest = z.infer<typeof emitRequestSchema>;
export type WhenRequest = z.infer<typeof whenRequestSchema>;
export type NowRequest = z.infer<typeof nowRequestSchema>;
export type ObserveRequest = z.input<typeof observeRequestSchema>;
export type ObserveResponse = z.infer<typeof observeResponseSchema>;
export type WatchState = z.infer<typeof watchSchema>;
export type CheckInRequest = z.infer<typeof checkInRequestSchema>;
export type CheckOutRequest = z.infer<typeof checkOutRequestSchema>;
export type StatusRequest = z.infer<typeof statusRequestSchema>;
export type StatusResponse = z.infer<typeof statusResponseSchema>;
export type AgentsRequest = z.infer<typeof agentsRequestSchema>;
export type AgentsResponse = z.infer<typeof agentsResponseSchema>;
export type SensorsResponse = z.infer<typeof sensorsResponseSchema>;
export type UseRequest = z.infer<typeof useRequestSchema>;
export type UseResponse = z.infer<typeof useResponseSchema>;
export type ShareRequest = z.infer<typeof shareRequestSchema>;
export type ShareResponse = z.infer<typeof shareResponseSchema>;
export type PlacesResponse = z.infer<typeof placesResponseSchema>;
export type NearbyDevice = z.infer<typeof nearbyDeviceSchema>;
export type ViewState = z.infer<typeof viewStateSchema>;
export type PairResponse = z.infer<typeof pairResponseSchema>;
export type HandOffRequest = z.infer<typeof handOffRequestSchema>;
export type OpenChatRequest = z.infer<typeof openChatRequestSchema>;
export type ScreenRequest = z.infer<typeof screenRequestSchema>;
export type TypedRequest = z.infer<typeof typedRequestSchema>;
export type VoiceState = z.infer<typeof voiceStateSchema>;
export type LearnRequest = z.infer<typeof learnRequestSchema>;
