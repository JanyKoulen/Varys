import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { AgentKind } from "../agents/kind.js";
import { builtInAgents } from "../agents/kinds.js";
import { type AgentInfo, agentName } from "../chats/agent-registry.js";
import { type Harness, harnessOf } from "../chats/harness.js";
import type { ControlClient } from "../control/control-client.js";
import { maxKeyFrames, maxObserveSeconds } from "../control/control-protocol.js";
import { customEventNameProblem } from "../core/events.js";
import { soundEventNames } from "../core/sounds.js";
import { spokenLessonWords } from "../senses/lesson-words.js";

// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). Varys only needs a few
// tools, which doesn't justify the official SDK and its HTTP server dependencies.

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const maxAskSeconds = 55;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface ToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

const tools = [
  {
    name: "say",
    description:
      "Say something out loud to the user through Varys's speaker. Keep it to one or two short sentences.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to say" },
        device: { type: "string", description: "Speaker device id; omit for the default" },
        urgency: {
          type: "string",
          enum: ["reply", "update", "fyi"],
          description:
            "reply (default): an answer to the user, said soon. update: progress they didn't ask for, said at the next pause together with other agents' updates. fyi: kept until they check on the agents.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "look",
    description:
      "Get the current frame from one of Varys's cameras, to see the room or what the user shows you. When the user wants a picture taken, to keep or send, set photo: Varys takes one full-quality photo, saves it as a JPEG file and returns its path with a smaller copy to look at. Send or attach that file as it is.",
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Camera device id; omit for the default" },
        photo: {
          type: "boolean",
          description: "Take a full-quality photo and save it as a file (default false)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "now",
    description:
      'What Varys senses right now, in a few lines and no picture: who is in view and whether it\'s the user, what the microphone hears, sounds and light in the last minute, and whether a conversation is open. E.g. before speaking up, or for "who\'s there?" or "what was that sound?". Use look to see the picture.',
    inputSchema: {
      type: "object",
      properties: {
        place: { type: "string", description: "Only this place; omit for every place" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "watch",
    description:
      "Watch a place for a while, e.g. while the user shows you something for a few minutes, then get back what happened: who was in view, how much moved and when, a movement that repeated and how often, what was heard, and the few frames that differ most, instead of every frame. Returns when the time is up. For a single moment, use now or look.",
    inputSchema: {
      type: "object",
      properties: {
        seconds: {
          type: "integer",
          minimum: 5,
          maximum: maxObserveSeconds,
          description: `How long to watch, at most ${maxObserveSeconds}`,
        },
        frames: {
          type: "integer",
          minimum: 0,
          maximum: maxKeyFrames,
          description: `How many key frames to get back (default 4, at most ${maxKeyFrames}; 0 for the summary only)`,
        },
        place: { type: "string", description: "Watch this place; omit for the one with a camera" },
      },
      required: ["seconds"],
      additionalProperties: false,
    },
  },
  {
    name: "ask",
    description:
      "Ask the user a short question out loud and wait for the spoken answer (transcribed, may be misheard).",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to ask" },
        device: { type: "string", description: "Device id; omit for the default" },
        timeout_seconds: {
          type: "integer",
          minimum: 5,
          maximum: maxAskSeconds,
          description: `How long to wait for an answer (default 30, at most ${maxAskSeconds})`,
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "learn",
    description:
      'Learn the user\'s voice or face now, when they ask for it (e.g. "learn my voice", "remember my face"). Varys says `say` out loud, then listens to the user talk for a few seconds (voice) or looks at them through the camera (face), and plays a tone when it has enough. It replaces what Varys knew of that before. Takes 10 to 60 seconds; end your turn afterwards with a few words on how it went. Only the user\'s own voice and face are learned, kept as numbers, never as recordings or pictures.',
    inputSchema: {
      type: "object",
      properties: {
        what: { type: "string", enum: ["voice", "face"] },
        say: {
          type: "string",
          description:
            "What Varys says first, in the user's language, e.g. \"Talk to me for about ten seconds, about anything.\" Omit for Varys's own words.",
        },
        place: { type: "string", description: "The place's name; omit for where the user is" },
      },
      required: ["what"],
      additionalProperties: false,
    },
  },
  {
    name: "checkin",
    description:
      "Tell Varys a short spoken name for this session and its role, e.g. when the user names it or your task changes.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'e.g. "Claude on the zap fix"' },
        role: { type: "string", description: "One line on what this session does" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "emit",
    description:
      "Send Varys a custom event, e.g. build_failed when tests fail. Varys runs the user's routines that start with `on: <event>`. To react to an event later, write a routine file in ~/Varys General/routines with that `on:` line.",
    inputSchema: {
      type: "object",
      properties: {
        event: {
          type: "string",
          description: "Event name: lowercase letters, digits, _ or -, e.g. build_failed",
        },
        data: { type: "string", description: "Short details the routine may use" },
        device: { type: "string", description: "Device it concerns; omit if none" },
      },
      required: ["event"],
      additionalProperties: false,
    },
  },
  {
    name: "when",
    description: `Wait for something Varys can sense, then act on it, with no tokens used while waiting. Use it for "tell me when the doorbell rings", or to carry on when the user is back at their desk. Events: person_entered (someone comes in), person_left (the room empties), lights_on, a sound (${soundEventNames.join(", ")}), any other everyday sound by its name in snake_case, e.g. microwave_oven, vacuum_cleaner, water_tap, printer or music (it fires when the sound starts), or a custom event. When it happens, Varys speaks the say text and, in a session the user opened, sends this session a message so it can carry on. Fires once. With cancel, stops waiting for that event instead, e.g. when the user says "never mind the doorbell"; the now tool lists what Varys waits for.`,
    inputSchema: {
      type: "object",
      properties: {
        event: { type: "string", description: "e.g. doorbell or person_entered" },
        say: {
          type: "string",
          description:
            'One short sentence Varys says when it happens, e.g. "Someone\'s at the door."',
        },
        place: { type: "string", description: "Only in this place; omit for anywhere" },
        within_minutes: {
          type: "integer",
          minimum: 1,
          maximum: 1440,
          description: "Stop waiting after this long (default 720, at most 1440)",
        },
        cancel: {
          type: "boolean",
          description: "True to stop waiting for this event instead of starting to wait",
        },
      },
      required: ["event"],
      additionalProperties: false,
    },
  },
  {
    name: "handoff",
    description:
      "Run the user's request in one of their projects' folders instead of here, e.g. a question about its code or a PR. Its answer is said to the user when it comes.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "The project's name, as Varys listed it" },
        request: {
          type: "string",
          description:
            'What the user asked, in their words, as their request to that chat, e.g. "Check the latest PR and tell me if it is green" (not "The user said: …"), with anything the project needs to know',
        },
        same_chat: {
          type: "boolean",
          description:
            "True to put it in the user's own chat in the project (the open one, else their latest), when they ask for that or it carries on what they are doing there. Leave out for a task that stands on its own: it gets a new chat.",
        },
        name: {
          type: "string",
          description:
            'Two to five plain words naming the chat in the user\'s list of sessions, e.g. "review the code quality" or "check the latest PR". Varys tells the chat apart by it.',
        },
      },
      required: ["project", "request", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "open_chat",
    description:
      "Open a new chat for a job only computer use can do, which runs Varys starts can't use: in the user's Claude app, with the request typed in, which you then send for them. The user approves each app it uses there. Not for other work: handoff and tell reach the user's chats.",
    inputSchema: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description:
            'What the user asked, in their words, as their request to that chat, with what you already tried, e.g. "Read the address the location app shows for my sister. Its window couldn\'t be read through AppleScript, so use computer use."',
        },
      },
      required: ["request"],
      additionalProperties: false,
    },
  },
  {
    name: "tell",
    description:
      "Pass the user's words on to one of their open agent sessions, e.g. information they want it to have. Its answer is said to the user when it comes. When the user names a chat, pass it with that name even if your background doesn't list it: Varys knows every open one, and if none fits it says which are open and whether that one has closed, so tell the user that instead of doing the job another way.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "The session's name, as Varys listed it or as the user said it",
        },
        text: { type: "string", description: "What to pass on, in the user's words" },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
] as const;

/**
 * Told to a session the user opened (Claude Code puts it in the session's instructions), so it
 * knows the user may hear it rather than read it.
 */
export const sessionInstructions = [
  "Varys is the user's voice assistant on this computer. The user may have left this screen and",
  "hear you through Varys instead. When a turn that took a while ends, Varys says the first",
  "sentence of your last message out loud, with this session's name, and the question you end",
  "on, if any: so start your last message with the outcome in one plain sentence. If you need",
  "the user's decision to go on, end your turn with one short question, or use ask when an",
  "answer is needed now. To pass the user a message, use say; now tells you whether they are",
  "in the room, and when waits for them to come back. Use say only for something they'd want",
  "to hear right away, not for progress.",
].join(" ");

const tellArgs = z.object({ to: z.string().min(1).max(80), text: z.string().min(1).max(4000) });

/** Tools only Varys's own runs get: a session the user opened is where the user already is. */
const ownRunTools = new Set(["handoff", "tell", "open_chat"]);

const openChatArgs = z.object({ request: z.string().trim().min(1).max(4000) });

const handOffArgs = z.object({
  project: z.string().min(1),
  request: z.string().min(1).max(4000),
  same_chat: z.boolean().optional(),
  name: z.string().trim().min(1).max(80),
});

const learnArgs = z.object({
  what: z.enum(["voice", "face"]),
  say: z.string().min(1).max(300).optional(),
  place: z.string().min(1).max(64).optional(),
});
const sayArgs = z.object({
  text: z.string().min(1).max(2000),
  device: z.string().optional(),
  urgency: z.enum(["reply", "update", "fyi"]).optional(),
});
const emitArgs = z.object({
  event: z.string().min(1).max(64),
  data: z.string().max(2000).optional(),
  device: z.string().optional(),
});
const lookArgs = z.object({ device: z.string().optional(), photo: z.boolean().default(false) });
const nowArgs = z.object({ place: z.string().min(1).max(64).optional() });
const watchArgs = z.object({
  seconds: z.number().int().min(5).max(maxObserveSeconds),
  frames: z.number().int().min(0).max(maxKeyFrames).default(4),
  place: z.string().min(1).max(64).optional(),
});
/**
 * A run Varys started gives up on its request after five minutes, and Codex on a tool after
 * one, so a watch there is kept shorter.
 */
const ownRunWatchSeconds = 240;
const codexWatchSeconds = 55;
/** Stops waiting for an event, and says what that stopped or what Varys does wait for. */
async function stopWaiting(client: ControlClient, event: string): Promise<string> {
  const stopped = await client.cancelWhen(event);
  if (stopped.length > 0) {
    const say = stopped.flatMap((watch) => (watch.say === undefined ? [] : [watch.say]));
    return `Stopped waiting for ${event}${say.length === 0 ? "" : `; Varys won't say "${say.join('" or "')}"`}.`;
  }
  const left = [...new Set((await client.watches()).map((watch) => watch.event))];
  return left.length === 0
    ? `Varys wasn't waiting for ${event}, or for anything else.`
    : `Varys wasn't waiting for ${event}. It waits for: ${left.join(", ")}.`;
}

/** What `when` tells the agent about the sound it waits for, or a name close to one. */
function heardAs(watch: { event: string; hears?: string; soundsNear?: string[] }): string {
  if (watch.hears !== undefined) return ` Varys listens for ${watch.hears}.`;
  if (watch.soundsNear === undefined || watch.soundsNear.length === 0) return "";
  return ` ${watch.event} isn't a sound Varys knows, so only an event of that name fires it. To wait for a sound, call when again with ${watch.soundsNear.join(" or ")}.`;
}

const whenArgs = z.object({
  event: z.string().min(1).max(64),
  say: z.string().min(1).max(300).optional(),
  place: z.string().min(1).max(64).optional(),
  within_minutes: z.number().int().min(1).max(1440).optional(),
  cancel: z.boolean().optional(),
});
const checkinArgs = z.object({
  name: z.string().min(1).max(80).optional(),
  role: z.string().min(1).max(200).optional(),
});
const askArgs = z.object({
  question: z.string().min(1).max(500),
  device: z.string().optional(),
  timeout_seconds: z.number().int().min(5).max(maxAskSeconds).default(30),
});

const requestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

function text(message: string, isError = false): ToolResult {
  return isError
    ? { content: [{ type: "text", text: message }], isError }
    : { content: [{ type: "text", text: message }] };
}

function device(value: string | undefined): { deviceId?: string } {
  return value === undefined ? {} : { deviceId: value };
}

/**
 * A short spoken name for the agent that connected, e.g. "Claude", from the name its MCP client
 * gives, which holds the agent's id or short name.
 */
export function askerName(
  clientName: unknown,
  kinds: readonly AgentKind[] = builtInAgents,
): string | undefined {
  if (typeof clientName !== "string") return undefined;
  const name = clientName.toLowerCase();
  return kinds.find(
    (kind) => name.includes(kind.id) || name.includes(kind.shortLabel.toLowerCase()),
  )?.shortLabel;
}

/** Who is calling, so the user's replies can find this session again. */
interface Caller {
  from: string | undefined;
  agent: AgentInfo | undefined;
  /** Renames the session in Varys's list; undefined for Varys's own runs. */
  checkIn: ((name?: string, role?: string) => Promise<string>) | undefined;
  canEmit: boolean;
}

async function callTool(
  client: ControlClient,
  name: unknown,
  args: unknown,
  { from, agent, checkIn, canEmit }: Caller,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "say": {
        const parsed = sayArgs.parse(args ?? {});
        await client.say({
          text: parsed.text,
          ...device(parsed.device),
          ...(agent === undefined ? {} : { agent }),
          ...(parsed.urgency === undefined ? {} : { urgency: parsed.urgency }),
        });
        return text(parsed.urgency === "fyi" ? "Kept it for when the user checks in." : "Said it.");
      }
      case "look": {
        const parsed = lookArgs.parse(args ?? {});
        if (parsed.photo) {
          const photo = await client.photo(device(parsed.device));
          const size = photo.width > 0 ? ` (${photo.width}×${photo.height})` : "";
          return {
            content: [
              {
                type: "text",
                text: `${photo.instead === undefined ? "" : `${photo.instead} `}Saved the photo${size} at ${photo.path}. The picture below is a smaller copy; read the file for fine detail.`,
              },
              { type: "image", data: photo.preview, mimeType: "image/jpeg" },
            ],
          };
        }
        const jpeg = await client.look(device(parsed.device));
        // Image only: Codex drops `content` when structured content is present.
        return {
          content: [
            { type: "image", data: Buffer.from(jpeg).toString("base64"), mimeType: "image/jpeg" },
          ],
        };
      }
      case "now": {
        const parsed = nowArgs.parse(args ?? {});
        return text(await client.now(parsed.place === undefined ? {} : { place: parsed.place }));
      }
      case "watch": {
        const parsed = watchArgs.parse(args ?? {});
        const limit =
          from === "Codex" ? codexWatchSeconds : canEmit ? undefined : ownRunWatchSeconds;
        const seconds = limit === undefined ? parsed.seconds : Math.min(parsed.seconds, limit);
        const result = await client.observe({
          seconds,
          frames: parsed.frames,
          ...(parsed.place === undefined ? {} : { place: parsed.place }),
        });
        const shorter =
          seconds === parsed.seconds
            ? ""
            : from === "Codex"
              ? `\nWatched ${seconds} s, the longest Codex waits for a tool; for longer, run \`varys watch ${parsed.seconds}s\` in the shell.`
              : `\nWatched ${seconds} s, the longest a request Varys runs can wait.`;
        return {
          content: [
            { type: "text", text: `${result.text}${shorter}` },
            ...result.frames.flatMap((frame) => [
              { type: "text" as const, text: `Frame at ${frame.note}` },
              { type: "image" as const, data: frame.image, mimeType: "image/jpeg" },
            ]),
          ],
        };
      }
      case "ask": {
        const parsed = askArgs.parse(args ?? {});
        const answer = await client.ask({
          question: parsed.question,
          timeoutMs: parsed.timeout_seconds * 1000,
          ...device(parsed.device),
          // "my-app asks…", so the user knows which session is asking.
          ...(agent !== undefined ? { from: agent.name } : from === undefined ? {} : { from }),
          ...(agent === undefined ? {} : { agent }),
        });
        return text(answer === "" ? "(no answer)" : answer);
      }
      case "learn": {
        const parsed = learnArgs.parse(args ?? {});
        const lesson = await client.learn({
          what: parsed.what,
          say: parsed.say ?? spokenLessonWords[parsed.what],
          ...(parsed.place === undefined ? {} : { place: parsed.place }),
        });
        return text(
          lesson.learned
            ? `Learned the user's ${lesson.what} from ${lesson.samples} samples, in place of what Varys knew before. Varys played a tone when it had enough; tell the user in a few words.`
            : `${lesson.text} (Varys's words to the user; say it in a few words.)`,
        );
      }
      case "checkin": {
        const parsed = checkinArgs.parse(args ?? {});
        if (checkIn === undefined) return text("Only sessions the user opened check in.", true);
        return text(`Listed as ${await checkIn(parsed.name, parsed.role)}.`);
      }
      case "handoff": {
        // Only Varys's own runs hand requests on; a session the user opened is already in place.
        if (canEmit) return text("Only Varys's own runs hand requests on.", true);
        const parsed = handOffArgs.parse(args ?? {});
        return text(
          await client.handOff({
            project: parsed.project,
            request: parsed.request,
            ...(parsed.same_chat === true ? { sameChat: true } : {}),
            name: parsed.name,
          }),
        );
      }
      case "open_chat": {
        // Only Varys's own runs lack computer use; a session the user opened has what it has.
        if (canEmit) return text("Only Varys's own runs open chats for the user.", true);
        const parsed = openChatArgs.parse(args ?? {});
        return text(await client.openChat({ request: parsed.request }));
      }
      case "tell": {
        // Varys's own runs pass words on; a session the user opened talks to them itself.
        if (canEmit) return text("Only Varys's own runs pass messages on.", true);
        const parsed = tellArgs.parse(args ?? {});
        return text(await client.tell(parsed));
      }
      case "when": {
        const parsed = whenArgs.parse(args ?? {});
        if (parsed.cancel === true) return text(await stopWaiting(client, parsed.event));
        // Only a session the user opened can be told later; Varys's own runs end.
        const tellable = agent !== undefined && checkIn !== undefined;
        if (parsed.say === undefined && !tellable) {
          return text(
            "Give `say`: this run will have ended by then, so only a spoken line can follow.",
            true,
          );
        }
        const watch = await client.when({
          event: parsed.event,
          ...(parsed.say === undefined ? {} : { say: parsed.say }),
          ...(parsed.place === undefined ? {} : { place: parsed.place }),
          ...(parsed.within_minutes === undefined
            ? {}
            : { withinMs: Math.max(1, parsed.within_minutes) * 60_000 }),
          ...(tellable ? { agent } : {}),
          ...(from === undefined ? {} : { by: from }),
        });
        const until = new Date(watch.until).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });
        const then = tellable
          ? " This session gets a message when it happens; end your turn now instead of waiting."
          : "";
        return text(`Waiting for ${watch.event} until ${until}.${heardAs(watch)}${then}`);
      }
      case "emit": {
        if (!canEmit) {
          return text("Runs Varys started can't emit events.", true);
        }
        const parsed = emitArgs.parse(args ?? {});
        const problem = customEventNameProblem(parsed.event);
        if (problem !== undefined) {
          return text(problem, true);
        }
        const source = agent?.name ?? from;
        await client.emit({
          name: parsed.event,
          ...(parsed.data === undefined || parsed.data === "" ? {} : { data: parsed.data }),
          ...(source === undefined ? {} : { source }),
          ...device(parsed.device),
        });
        return text(`Sent ${parsed.event}.`);
      }
      default:
        return text(`Unknown tool: ${String(name)}`, true);
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return text(
        `Invalid arguments: ${error.issues.map((issue) => issue.message).join("; ")}`,
        true,
      );
    }
    return text(error instanceof Error ? error.message : String(error), true);
  }
}

export interface McpServerOptions {
  client: ControlClient;
  version: string;
  /**
   * Whether this is a session the user opened, which lists itself with Varys. Off for Varys's
   * own runs.
   */
  inbox?: boolean;
  /** Whether the `emit` tool is offered. Off for Varys's own runs. */
  canEmit?: boolean;
  /**
   * Whether Claude Code keeps the tools loaded instead of finding them with a search first,
   * which costs a whole step. On for Varys's own runs, whose answers often start with `look` or
   * `say`; off in the user's sessions, which use them rarely and pay for each loaded tool.
   */
  alwaysLoad?: boolean;
  /** The session's folder, for its spoken name. */
  folder?: string;
  newId?: () => string;
  /** Finds the agent process this server runs under, e.g. Claude Code's. */
  harness?: () => Promise<Harness | undefined>;
  /** The agents Varys knows, to tell which one connected; the built-in ones by default. */
  kinds?: readonly AgentKind[];
  /** How often the session tells Varys it is still open. */
  heartbeatMs?: number;
}

export interface McpHandler {
  (message: unknown): Promise<Json | undefined>;
  /** Takes the session off Varys's list. */
  close(): Promise<void>;
}

/** Handles one JSON-RPC message and returns the response, or undefined for notifications. */
export function createMcpHandler(options: McpServerOptions): McpHandler {
  const id = (options.newId ?? randomUUID)();
  const folder = options.folder ?? process.cwd();
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const stopped = new AbortController();
  const canEmit = options.canEmit !== false;
  let from: string | undefined;
  let agent: AgentInfo | undefined;
  /** The name from the folder, and one the session picked for itself. */
  let baseName = "";
  let chosenName: string | undefined;
  let registration: Promise<{ harnessPid?: number; harness?: string }> | undefined;
  let checkedIn = false;

  const checkIn = async (name?: string, role?: string): Promise<string> => {
    const self = agent as AgentInfo;
    const found = await (registration as NonNullable<typeof registration>);
    if (name !== undefined && name.trim() !== "") chosenName = name;
    // Not the name Varys handed back: after a restart, Varys adds the first task's words again.
    self.name = await options.client.checkIn({
      agent: { id: self.id, name: baseName },
      folder,
      ...(found.harnessPid === undefined ? {} : { harnessPid: found.harnessPid }),
      ...(found.harness === undefined ? {} : { harness: found.harness }),
      ...(chosenName === undefined ? {} : { name: chosenName }),
      ...(role === undefined ? {} : { role }),
    });
    checkedIn = true;
    return self.name;
  };

  /** Finds the agent's process, to join this session to its hooks' reports. */
  const register = async () => {
    const find = options.harness ?? (() => harnessOf(process.ppid, options.kinds));
    const harness = await find().catch(() => undefined);
    return harness === undefined ? {} : { harnessPid: harness.pid, harness: harness.agent };
  };

  const heartbeat = async () => {
    while (!stopped.signal.aborted) {
      // Varys isn't running or restarted: the next beat lists the session again.
      await checkIn().catch(() => {});
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, heartbeatMs);
        timer.unref?.();
        stopped.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    }
  };

  const handle = async (message: unknown): Promise<Json | undefined> => {
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    }
    const { id: requestId, method, params } = parsed.data;
    if (requestId === undefined) return undefined;
    const reply = (result: unknown): Json => ({
      jsonrpc: "2.0",
      id: requestId,
      result: result as Json,
    });

    switch (method) {
      case "initialize": {
        const clientInfo = params?.clientInfo;
        from =
          typeof clientInfo === "object" && clientInfo !== null && "name" in clientInfo
            ? askerName(clientInfo.name, options.kinds)
            : undefined;
        if (options.inbox === true && registration === undefined) {
          baseName = agentName(from, folder);
          agent = { id, name: baseName };
          registration = register();
          void heartbeat();
        }
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && supportedVersions.includes(requested)
            ? requested
            : supportedVersions[0];
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "varys", version: options.version },
          ...(options.inbox === true ? { instructions: sessionInstructions } : {}),
        });
      }
      case "ping":
        return reply({});
      case "tools/list": {
        const offered = tools.filter((tool) =>
          canEmit ? !ownRunTools.has(tool.name) : tool.name !== "emit",
        );
        return reply({
          tools:
            options.alwaysLoad === true
              ? offered.map((tool) => ({ ...tool, _meta: { "anthropic/alwaysLoad": true } }))
              : offered,
        });
      }
      case "tools/call":
        return reply(
          await callTool(options.client, params?.name, params?.arguments, {
            from,
            agent,
            checkIn: registration === undefined ? undefined : checkIn,
            canEmit,
          }),
        );
      default:
        return {
          jsonrpc: "2.0",
          id: requestId,
          error: { code: -32601, message: `Unknown method: ${method}` },
        };
    }
  };

  return Object.assign(handle, {
    close: async () => {
      stopped.abort();
      if (checkedIn) await options.client.checkOut({ id }).catch(() => {});
    },
  });
}

/** Serves MCP over stdin and stdout until stdin closes. Diagnostics go to stderr only. */
export async function serveMcp(
  options: McpServerOptions,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const handle = createMcpHandler(options);
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      output.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      continue;
    }
    // Requests run concurrently, so a slow `ask` doesn't hold up pings or other calls.
    const task = handle(message).then((response) => {
      if (response !== undefined) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await handle.close();
  await Promise.all(pending);
}
