import { z } from "zod";
import type { AgentInfo } from "../chats/agent-registry.js";
import { type ControlClient, NotRunningError } from "../control/control-client.js";
import {
  maxActionLength,
  maxKeyFrames,
  maxLookBackMinutes,
  maxObserveSeconds,
  maxSendOkActionLength,
  screenRequestSchema,
} from "../control/control-protocol.js";
import { clockTime } from "../core/clock.js";
import { defined } from "../core/defined.js";
import { customEventNameProblem } from "../core/events.js";
import { personArrivedEvent, personNameSchema } from "../core/people.js";
import { soundEventNames } from "../core/sounds.js";
import { errorMessage } from "../core/unknown.js";
import { spokenLessonWords, spokenPersonLessonWords } from "../senses/lesson-words.js";
import { seenEventName } from "../senses/watches.js";

// Varys's MCP tools. Each one is defined once: its arguments are a zod schema, which both checks
// a call and becomes the JSON Schema an agent sees in `tools/list`.

export interface ToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

/**
 * Tells the agent how far a long call has got (MCP's progress notifications), when it asked to
 * hear. Claude Code shows the latest in its task list once a call runs in the background.
 */
export interface Progress {
  /** A line on what is happening, and how much of `total` is `done`, when that is known. */
  report(message: string, done?: number, total?: number): void;
  /** How often a call that goes on by itself, such as a watch, reports. */
  everyMs: number;
}

/** Who is calling, so the user's replies can find this session again. */
export interface Caller {
  /** The agent's short name from its MCP client, e.g. "Claude". */
  from: string | undefined;
  /** This session in Varys's list; undefined for Varys's own runs. */
  agent: AgentInfo | undefined;
  /** Renames the session in Varys's list; undefined for Varys's own runs. */
  checkIn: ((name?: string, role?: string) => Promise<string>) | undefined;
  /** A session the user opened, rather than a run Varys started. */
  userSession: boolean;
  /**
   * Whether the agent already has the user's own tools: a session the user opened, or one of
   * Varys's runs given them, such as a spoken request. Only such an agent may leave a wait
   * something to do later, which runs with the user's own tools.
   */
  userTools: boolean;
  /**
   * Whether Varys can pass this session a message later, e.g. when something it waits for
   * happens: only a session the user opened, of an agent that takes messages (Claude Code).
   */
  takesMessages: () => Promise<boolean>;
  /** Aborts when the agent cancels the call or goes away. */
  signal?: AbortSignal;
  /**
   * How long the agent waits for a tool call, in seconds, when it is known: `varys setup`
   * sets it in Codex's config and tells the server with `varys mcp --tool-timeout`.
   */
  toolTimeoutSeconds?: number;
  /** Where to say how a long call is going; undefined when the agent didn't ask. */
  progress?: Progress;
}

/**
 * Which callers get a tool. Varys's own runs hand work on to the user's sessions; a session the
 * user opened is already where the user is, and only it may set routines off with events.
 */
type Audience = "everyone" | "user sessions" | "own runs";

/**
 * What a tool does to the world, as MCP describes it (spec 2025-03-26 on). Agents use it to
 * decide what needs the user's approval; Codex, for one, lets read-only tools run without asking
 * and side by side. A hint left out means the cautious default: may change things, may destroy
 * something, may reach the internet.
 */
interface ToolAnnotations {
  /** How a person sees the tool's name. */
  title: string;
  /** Changes nothing: it only looks or listens. */
  readOnlyHint: boolean;
  /** May replace or remove something, rather than only add. */
  destructiveHint?: boolean;
  /** Calling it again with the same arguments changes nothing more. */
  idempotentHint?: boolean;
  /** Reaches beyond this computer and Varys's own devices. */
  openWorldHint?: boolean;
}

interface ToolDefinition<Args extends z.ZodObject> {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  /** Its arguments. Unknown ones are dropped, as agents sometimes add their own. */
  args: Args;
  audience: Audience;
  /**
   * Kept loaded in the user's own sessions too, instead of found by a search first: the few
   * tools a chat needs at the moment the user is away, to tell them or ask them. A chat that
   * had to think of Varys and search for it first didn't.
   */
  upfront?: boolean;
  /** What the tool answers a caller it isn't for. */
  notForCaller?: string;
  run(args: z.output<Args>, client: ControlClient, caller: Caller): Promise<ToolResult>;
}

/** A tool whose `run` checks its own arguments, so tools of every shape fit in one list. */
export interface Tool extends Omit<ToolDefinition<z.ZodObject>, "run"> {
  /** Checks the arguments and runs; throws a `z.ZodError` for arguments that don't fit. */
  run(args: unknown, client: ControlClient, caller: Caller): Promise<ToolResult>;
}

function tool<Args extends z.ZodObject>(definition: ToolDefinition<Args>): Tool {
  return {
    ...definition,
    run: (args, client, caller) => definition.run(definition.args.parse(args), client, caller),
  };
}

function text(message: string, isError = false): ToolResult {
  return isError
    ? { content: [{ type: "text", text: message }], isError }
    : { content: [{ type: "text", text: message }] };
}

/** The device asked for; none, the default, for an empty one, as agents sometimes send. */
function device(value: string | undefined): { deviceId?: string } {
  return value === undefined || value.trim() === "" ? {} : { deviceId: value };
}

const maxAskSeconds = 55;
/**
 * A run Varys started gives up on its request after five minutes, and Codex on a tool after
 * one unless setup gave it longer, so a watch there is kept shorter.
 */
const ownRunWatchSeconds = 240;
const codexWatchSeconds = 55;
/** Time a watch leaves for its answer to reach the agent before the agent's own limit. */
const answerMarginSeconds = 5;

/** The longest a caller can wait for a watch, and why; undefined when it waits as long as needed. */
function watchLimit({
  from,
  userSession,
  toolTimeoutSeconds,
}: Caller): { seconds: number; why: string } | undefined {
  const limits: { seconds: number; why: string }[] = [];
  if (toolTimeoutSeconds !== undefined) {
    limits.push({
      seconds: Math.max(1, toolTimeoutSeconds - answerMarginSeconds),
      why: `the longest ${from ?? "this agent"} waits for a tool`,
    });
  } else if (from === "Codex") {
    limits.push({ seconds: codexWatchSeconds, why: "the longest Codex waits for a tool" });
  }
  if (!userSession) {
    limits.push({ seconds: ownRunWatchSeconds, why: "the longest a request Varys runs can wait" });
  }
  return limits.sort((a, b) => a.seconds - b.seconds)[0];
}

const deviceArg = (what: string) =>
  z.string().optional().describe(`${what} device id; omit for the default`);

/** Stops waiting for an event, and says what that stopped or what Varys does wait for. */
async function stopWaiting(client: ControlClient, event: string): Promise<string> {
  const stopped = await client.cancelWhen(event);
  if (stopped.length > 0) {
    const say = stopped.flatMap((watch) => (watch.say === undefined ? [] : [watch.say]));
    if (say.length === 0) return `Stopped waiting for ${event}.`;
    const lines = `Varys won't say "${say.join('" or "')}"`;
    // A line that ends a sentence itself ends this one: no second full stop after its quote.
    return `Stopped waiting for ${event}; ${lines}${/[.!?]$/.test(say.at(-1) ?? "") ? "" : "."}`;
  }
  const left = [...new Set((await client.watches()).map((watch) => watch.event))];
  return left.length === 0
    ? `Varys wasn't waiting for ${event}, or for anything else.`
    : `Varys wasn't waiting for ${event}. It waits for: ${left.join(", ")}.`;
}

/** What `when` tells the agent Varys keeps an eye or ear out for, or names close to one. */
function lookout(watch: { event: string; lookout?: string; near?: string[] }): string {
  if (watch.lookout !== undefined) return ` Varys is ${watch.lookout}.`;
  if (watch.near === undefined || watch.near.length === 0) return "";
  return ` ${watch.event} isn't something Varys can hear or see, so only an event of that name fires it. To wait for something it senses, call when again with ${watch.near.join(" or ")}.`;
}

/**
 * What the agent is told of its line: said, or why not yet. "Said it." for a line kept for later
 * left the agent sure the user had heard it.
 */
function heldLine(held: "busy" | "pause" | "away" | "asked" | "back" | undefined): string {
  switch (held) {
    case undefined:
      return "Said it.";
    case "busy":
      return "Varys is talking with the user, so it says it as soon as they're done.";
    case "pause":
      return "Varys says it at the next pause, with other agents' updates.";
    case "away":
      return "Nobody is in view, so Varys keeps it and says it when someone comes back. If the user should see it sooner, put it in your reply too.";
    case "asked":
      return "Kept it for when the user checks in. If they should see it sooner, put it in your reply too.";
    case "back":
      return "Not now, from what Varys knows of the user and the moment: kept for when they next walk in. If they should see it sooner, put it in your reply too.";
  }
}

/** Says how far a watch has got, every so often until it ends; returns what stops it. */
function reportWatching(progress: Progress | undefined, seconds: number, place?: string) {
  if (progress === undefined) return () => {};
  const started = Date.now();
  const report = () => {
    const done = Math.min(seconds, Math.round((Date.now() - started) / 1000));
    progress.report(
      `Watching${place === undefined ? "" : ` ${place}`}: ${done} of ${seconds} s`,
      done,
      seconds,
    );
  };
  report();
  const timer = setInterval(report, progress.everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

const say = tool({
  name: "say",
  annotations: {
    title: "Say out loud",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  description:
    "Say a short line out loud to the user through Varys's speaker, at the screen or across the room: an answer, something they asked to hear, or news they'd want now (a long task is done, you need them). It is spoken, so one or two plain sentences: no markdown, links, file paths or code. Progress nobody asked for goes as urgency update, and only for steps worth hearing.",
  args: z.object({
    text: z.string().min(1).max(2000).describe("What to say"),
    device: deviceArg("Speaker"),
    urgency: z
      .enum(["reply", "update", "fyi"])
      .optional()
      .describe(
        "reply (default): an answer to the user, said soon. update: progress they didn't ask for, said at the next pause together with other agents' updates. fyi: kept until they check on the agents.",
      ),
  }),
  audience: "everyone",
  upfront: true,
  async run(args, client, { agent }) {
    const { held } = await client.say({
      text: args.text,
      ...device(args.device),
      ...defined({ agent, urgency: args.urgency }),
    });
    return text(heldLine(held));
  },
});

const look = tool({
  name: "look",
  annotations: {
    title: "Look through a camera",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  description:
    "See through one of Varys's cameras: the current frame, to see the room or what the user holds up (\"what's this?\" when they show the camera something: spoke gives the picture from when they asked, sharp a full-quality still to read small text). For who is there or what was heard, call now first: it is cheaper and has no picture. When the user wants a picture taken, to keep or send, set photo: Varys saves one full-quality JPEG in ~/Pictures/Varys and returns its path with a smaller copy to look at; send or attach that file as it is. Describe people only as far as the task needs.",
  args: z.object({
    device: deviceArg("Camera"),
    photo: z
      .boolean()
      .default(false)
      .describe("Take a full-quality photo and save it as a file (default false)"),
    sharp: z
      .boolean()
      .default(false)
      .describe(
        "A full-quality still to read small text, such as a letter or a label held up; shown, not saved (default false)",
      ),
    spoke: z
      .boolean()
      .default(false)
      .describe(
        'The picture from when the user last spoke to Varys, kept a minute: what they showed with "what\'s this?" though they may have put it down since (default false)',
      ),
  }),
  audience: "everyone",
  async run(args, client) {
    if (args.photo) {
      const photo = await client.photo(device(args.device));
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
    const { jpeg, note } = await client.look({
      ...device(args.device),
      sharp: args.sharp || undefined,
      spoke: args.spoke || undefined,
    });
    const image = {
      type: "image" as const,
      data: Buffer.from(jpeg).toString("base64"),
      mimeType: "image/jpeg",
    };
    // No structured content: Codex drops `content` when it is present.
    return { content: note === undefined ? [image] : [{ type: "text", text: note }, image] };
  },
});

const now = tool({
  name: "now",
  annotations: { title: "What Varys senses now", readOnlyHint: true, openWorldHint: false },
  description:
    'What Varys senses right now, in a few lines and no picture: the speaker, microphone and camera in use and which others are on, where the user is (the computer they are using, or the microphone that heard them best), who is in view and whether it\'s the user, everyday things in view such as a cat or a cup, what the microphone hears, sounds and light in the last minute, what Varys is waiting for, whether a conversation is open, and what the computer\'s screen shows the user: the app in front, its window and page, the selected text and what was just copied, and the user\'s other agent sessions on this computer (any agent) with what each is doing, so you know when another one works in your folder or needs the user. The cheap first check: before speaking up when the user may be away, and for "is anyone here?", "who\'s there?" or "what was that sound?". For what happened earlier ("did anyone come by while I was out?", "did the doorbell ring?"), set minutes: it then lists comings and goings, sounds and things seen with their clock times. Use look to see the picture.',
  args: z.object({
    place: z.string().min(1).max(64).optional().describe("Only this place; omit for every place"),
    minutes: z
      .number()
      .int()
      .min(1)
      .max(maxLookBackMinutes)
      .optional()
      .describe(`How far back to look, in minutes (default 1, at most ${maxLookBackMinutes})`),
  }),
  audience: "everyone",
  upfront: true,
  async run(args, client, caller) {
    return text(
      await client.now({
        ...defined({ place: args.place, minutes: args.minutes, caller: caller.agent?.id }),
      }),
    );
  },
});

const use = tool({
  name: "use",
  annotations: {
    title: "Pick a speaker, microphone or camera",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  description:
    'Pick the speaker, microphone or camera Varys uses, from the devices now lists, e.g. "talk to me through the TV" is role speaker, device "TV". Takes effect at once and is kept until changed. device "auto" lets Varys pick one that is on.',
  args: z.object({
    role: z.enum(["speaker", "microphone", "camera"]).describe("Which kind of device to pick"),
    device: z
      .string()
      .min(1)
      .max(128)
      .describe(
        'The device\'s name as now lists it, or a word of it such as "TV"; "auto" to let Varys pick',
      ),
    place: z.string().min(1).max(64).optional().describe("Only this place; omit for the first"),
  }),
  audience: "everyone",
  async run(args, client) {
    const auto = /^(auto|automatic)$/i.test(args.device);
    const choice = await client.use({
      role: args.role,
      ...defined({ device: auto ? undefined : args.device, place: args.place }),
    });
    if (choice.device === undefined) {
      return text(`The ${args.role} is automatic now: Varys uses one that is on.`);
    }
    return text(
      choice.ready
        ? `Using the ${args.role} of ${choice.device.name} now.`
        : `Picked the ${args.role} of ${choice.device.name}. It isn't on, so Varys uses it once it is.`,
    );
  },
});

const screen = tool({
  name: "screen",
  annotations: {
    title: "Act on this computer's screen",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
  description: [
    'Do what the user asks on this computer\'s screen, at once: "scroll down", "switch to the browser", "go back", "click Send", "open my downloads". Do all the moves in one call, as steps in order, e.g. [{"keys":"cmd+l"},{"type":"example.com\\n"}] to go to a site in the browser in front. It reads the front window\'s buttons, links and fields rather than a picture: press something by the words on it, and list only when you need to see what is there or the words are ambiguous; the list numbers each thing for press. Use the front app\'s own shortcuts for what it has one for, such as cmd+[ for back.',
    "It acts without asking: scrolling, switching apps, opening, typing in a field and pressing ordinary buttons. Before pressing what sends, posts, deletes, buys or can't be undone, make sure the user asked for exactly that, and ask them first with ask when they didn't.",
    "The result says what happened and what is in front now. When the move was the answer, reply with nothing or a word: the user sees it happen.",
  ].join(" "),
  args: screenRequestSchema,
  audience: "everyone",
  async run(args, client) {
    return text(await client.screen(args));
  },
});

const watch = tool({
  name: "watch",
  annotations: { title: "Watch for a while", readOnlyHint: true, openWorldHint: false },
  description:
    'Watch a place for a while ("watch me do this", "keep an eye on it for a few minutes"), using no tokens meanwhile, then get back what happened: who was in view, how much moved and when, a movement that repeated and how often (e.g. squats), what was heard, and the few frames that differ most. The counts come from the picture changing, so check them against the frames. With screen: true it watches this computer\'s screen instead, for when the user shows you how they do a task ("watch what I do"): which app was in front when, and the pictures of the screen that differ most; ask for 8 frames. Returns when the time is up, or sooner when the user says they are done. For a single moment, use now or look; to wait until something happens, use when.',
  args: z.object({
    seconds: z
      .number()
      .int()
      .min(5)
      .max(maxObserveSeconds)
      .describe(`How long to watch, at most ${maxObserveSeconds}`),
    frames: z
      .number()
      .int()
      .min(0)
      .max(maxKeyFrames)
      .default(4)
      .describe(
        `How many key frames to get back (default 4, at most ${maxKeyFrames}; 0 for the summary only)`,
      ),
    place: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("Watch this place; omit for the one with a camera"),
    screen: z
      .boolean()
      .optional()
      .describe("Watch this computer's screen instead of a place's camera"),
  }),
  audience: "everyone",
  async run(args, client, caller) {
    const limit = watchLimit(caller);
    const seconds = limit === undefined ? args.seconds : Math.min(args.seconds, limit.seconds);
    const stopReporting = reportWatching(
      caller.progress,
      seconds,
      args.screen === true ? "the screen" : args.place,
    );
    const result = await client
      .observe(
        {
          seconds,
          frames: args.frames,
          ...defined({ place: args.place, screen: args.screen }),
        },
        caller.signal,
      )
      .finally(stopReporting);
    const shorter =
      seconds === args.seconds || limit === undefined
        ? ""
        : `\nWatched ${seconds} s, ${limit.why}${caller.userSession ? `; for longer, run \`varys watch ${args.seconds}s\` in the shell` : ""}. If the user isn't done, watch again.`;
    return {
      content: [
        { type: "text", text: `${result.text}${shorter}` },
        ...result.frames.flatMap((frame) => [
          { type: "text" as const, text: `Frame at ${frame.note}` },
          { type: "image" as const, data: frame.image, mimeType: "image/jpeg" },
        ]),
      ],
    };
  },
});

const ask = tool({
  name: "ask",
  annotations: {
    title: "Ask out loud",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  description:
    "Ask the user a short question out loud and wait for their spoken answer, for a decision you need now while they may be away from the screen. The answer is transcribed speech: it can be misheard or come from someone else in the room, so confirm before anything destructive. Returns (no answer) when nobody answers in time; in a chat Varys can message, an answer that comes later, or once the user is back, reaches you as a new message, and the result says so. If the question can wait, end your turn on it instead: Varys reads it out.",
  args: z.object({
    question: z.string().min(1).max(500).describe("The question to ask"),
    device: deviceArg("Speaker"),
    timeout_seconds: z
      .number()
      .int()
      .min(5)
      .max(maxAskSeconds)
      .default(30)
      .describe(`How long to wait for an answer (default 30, at most ${maxAskSeconds})`),
  }),
  audience: "everyone",
  upfront: true,
  async run(args, client, { from, agent, signal, progress }) {
    progress?.report(
      `Asked out loud; waiting up to ${args.timeout_seconds} s for the spoken answer`,
    );
    const answer = await client.ask(
      {
        question: args.question,
        timeoutMs: args.timeout_seconds * 1000,
        ...device(args.device),
        // "my-app asks…", so the user knows which session is asking.
        ...(agent !== undefined ? { from: agent.name } : from === undefined ? {} : { from }),
        ...defined({ agent }),
      },
      signal,
    );
    return text(answer === "" ? "(no answer)" : answer);
  },
});

const learn = tool({
  name: "learn",
  annotations: {
    title: "Learn the user's voice or face, or someone's face",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  description:
    'Learn the user\'s voice or face now, when they ask for it ("learn my voice", "remember my face") or say Varys doesn\'t recognise them or keeps missing that it\'s them talking. Varys says `say` out loud, then listens to the user talk for a few seconds (voice) or looks at them through the camera (face), and plays a tone when it has enough. It replaces what Varys knew of that before. Takes 10 to 60 seconds; end your turn afterwards with a few words on how it went. With `name`, it learns the face of someone else the user names, with them in front of the camera ("this is Anna, remember her face"), so the now tool says when they are in view and <name>_arrived (e.g. anna_arrived) fires when one arrives; call it only when the user asks. `forget: true` with a name forgets that person\'s face ("forget Anna"). Voices and faces are kept on this computer as numbers, never as recordings or pictures.',
  args: z.object({
    what: z.enum(["voice", "face"]),
    say: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe(
        "What Varys says first, in the user's language, e.g. \"Talk to me for about ten seconds, about anything.\" Omit for Varys's own words.",
      ),
    place: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("The place's name; omit for where the user is"),
    name: personNameSchema
      .optional()
      .describe(
        "Someone the user names, by first name, e.g. Anna: learns their face (what: face), not the user's. Relearning a name replaces it.",
      ),
    forget: z
      .boolean()
      .optional()
      .describe("With name: forget that person's face instead of learning it"),
  }),
  audience: "everyone",
  async run(args, client, { signal, progress }) {
    const name = args.name;
    const whose = name === undefined ? `the user's ${args.what}` : `${name}'s face`;
    const lesson = await client.learn(
      {
        what: args.what,
        say:
          args.forget === true
            ? undefined
            : (args.say ??
              (name === undefined ? spokenLessonWords[args.what] : spokenPersonLessonWords(name))),
        ...defined({ place: args.place, name, forget: args.forget }),
      },
      progress === undefined
        ? undefined
        : (update) => {
            const doing = args.what === "voice" ? "Listening to" : "Looking at";
            const unit = args.what === "voice" ? "samples" : "looks";
            const line =
              update.note ??
              (update.started
                ? `${doing} ${whose}: ${update.samples} of ${update.needed} ${unit}`
                : `Getting ready to learn ${whose}`);
            progress.report(line, update.samples, update.needed);
          },
      signal,
    );
    if (lesson.forgot === true) return text(`${lesson.text} Tell the user in a few words.`);
    if (!lesson.learned)
      return text(`${lesson.text} (Varys's words to the user; say it in a few words.)`);
    return text(
      name === undefined
        ? `Learned the user's ${lesson.what} from ${lesson.samples} samples, in place of what Varys knew before. Varys played a tone when it had enough; tell the user in a few words.`
        : `Learned ${whose} from ${lesson.samples} samples, in place of any face Varys knew by that name. From now on, the now tool says when ${name} is in view, and ${personArrivedEvent(name)} fires when a camera sees ${name} arrive, for when and routines. Varys played a tone when it had enough; tell the user in a few words.`,
    );
  },
});

const checkin = tool({
  name: "checkin",
  annotations: {
    title: "Name this session",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  description:
    "Tell Varys a short spoken name for this session and its role, e.g. when the user names it or your task changes.",
  args: z.object({
    name: z.string().min(1).max(80).optional().describe('e.g. "Claude on the zap fix"'),
    role: z.string().min(1).max(200).optional().describe("One line on what this session does"),
  }),
  audience: "user sessions",
  notForCaller: "Only sessions the user opened check in.",
  async run(args, _client, { checkIn }) {
    if (checkIn === undefined) return text("Only sessions the user opened check in.", true);
    return text(`Listed as ${await checkIn(args.name, args.role)}.`);
  },
});

const emit = tool({
  name: "emit",
  annotations: { title: "Send an event to routines", readOnlyHint: false, openWorldHint: false },
  description:
    'Send Varys a custom event, e.g. build_failed when tests fail. Only the user\'s routines whose `on:` names that event react to it, so for "tell me every time the build fails", emit the event when it happens and, if no routine has that `on:` line yet, add one in ~/Varys General/routines (the varys skill has the format).',
  args: z.object({
    event: z
      .string()
      .min(1)
      .max(64)
      .describe("Event name: lowercase letters, digits, _ or -, e.g. build_failed"),
    data: z.string().max(2000).optional().describe("Short details the routine may use"),
    device: z.string().optional().describe("Device it concerns; omit if none"),
  }),
  audience: "user sessions",
  notForCaller: "Runs Varys started can't emit events.",
  async run(args, client, { from, agent }) {
    const problem = customEventNameProblem(args.event);
    if (problem !== undefined) return text(problem, true);
    const source = agent?.name ?? from;
    await client.emit({
      name: args.event,
      ...(args.data === undefined || args.data === "" ? {} : { data: args.data }),
      ...defined({ source }),
      ...device(args.device),
    });
    return text(`Sent ${args.event}.`);
  },
});

const when = tool({
  name: "when",
  annotations: {
    title: "Wait for something to happen",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  description: `Wait once for something Varys can sense, using no tokens while waiting, then act on it: "tell me when the doorbell rings", or "when I'm back at my desk, walk me through the diff" (person_entered). When it happens, Varys says the say line; in a session the user opened, it messages this session so it can carry on; and given an action, it runs the default agent once with the user's own tools to do it, e.g. "when Anna gets here, text her that the door is open" or "when the doorbell rings, check the camera and tell me if it's a delivery", and says its answer. Any message the action sends is asked out loud then, when the user may be out: when they asked for a message to go out then, give send_ok, and Varys asks them once now instead (paying, ordering, deleting and pushing are always asked). End your turn after calling it. For every time something happens, write a routine instead (the varys skill says how). Events: person_entered (someone comes in, such as the user back at their desk), person_left (the room empties), lights_on, a sound (${soundEventNames.join(", ")}), any other everyday sound by its name in snake_case, e.g. microwave_oven, vacuum_cleaner, water_tap, printer or music (it fires when the sound starts), a sound stopping as <sound>_stopped, e.g. music_stopped, dog_barking_stopped or vacuum_cleaner_stopped for "tell me when the dog stops barking" (it fires about 30 s after the sound was last heard), an everyday thing coming into camera view as <thing>_appeared or the last one leaving as <thing>_gone, e.g. cat_appeared, car_appeared, cell_phone_gone (things the camera knows: the 79 COCO kinds such as dog, bicycle, cup, bottle, laptop, book, dining_table; an extra one coming also counts, so with one car parked a second fires car_appeared), someone whose face the user had Varys learn (learn with a name) coming into view as <name>_arrived, e.g. anna_arrived, or a custom event. For anything else a camera could show, e.g. "a package by the front door", "the garage door open" or "the oven light off", give see in a few words, with the place whose camera shows it: each time the picture there changes and settles (at most every 30 s), Varys's own agent is asked whether one frame shows it, which costs a small run each time, so prefer a free event when one fits (cat_appeared, not see "a cat"). It also looks once right away, so if it is already true you hear at once. A wait to see something is named seen_ and its words, e.g. seen_package_by_front_door. Waits belong to Varys, not to this session: they outlast it, and now lists them. When the user calls one off ("never mind the doorbell"), call when with that event and cancel: true, even if another session started it.`,
  args: z.object({
    event: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe("e.g. doorbell or person_entered; leave out with see"),
    see: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Something a camera could show, in a few words, e.g. "a package by the front door"',
      ),
    say: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe('One short sentence Varys says when it happens, e.g. "Someone\'s at the door."'),
    action: z
      .string()
      .min(1)
      .max(maxActionLength)
      .optional()
      .describe(
        'What Varys does when it happens, as instructions for a run that knows nothing else, e.g. "Text Anna that the front door is open." Its answer is said out loud.',
      ),
    send_ok: z
      .boolean()
      .optional()
      .describe(
        `True only when the user asked for a message to go out then: Varys reads them the action now and asks once, and only their yes lets that one message go out without asking again. Needs an action of at most ${maxSendOkActionLength} characters.`,
      ),
    place: z.string().min(1).max(64).optional().describe("Only in this place; omit for anywhere"),
    within_minutes: z
      .number()
      .int()
      .min(1)
      .max(1440)
      .optional()
      .describe("Stop waiting after this long (default 720, at most 1440)"),
    cancel: z
      .boolean()
      .optional()
      .describe("True to stop waiting for this event instead of starting to wait"),
  }),
  audience: "everyone",
  async run(args, client, { from, agent, takesMessages, userTools }) {
    const event = args.event ?? (args.see === undefined ? undefined : seenEventName(args.see));
    if (event === undefined)
      return text("Give event, or see for something a camera could show.", true);
    if (args.cancel === true) return text(await stopWaiting(client, event));
    // An action runs with the user's own tools: a run granted less mustn't leave one behind.
    if (args.action !== undefined && !userTools) {
      return text(
        "This run can't leave Varys something to do later, since that would have tools this run doesn't. Leave out action and give say.",
        true,
      );
    }
    const sendOk = args.send_ok === true;
    if (sendOk && args.action === undefined) {
      return text("send_ok goes with an action: the one that sends the message.", true);
    }
    if (sendOk && (args.action?.trim().length ?? 0) > maxSendOkActionLength) {
      return text(
        `With send_ok, keep the action to a sentence or two (at most ${maxSendOkActionLength} characters): Varys reads it out to the user.`,
        true,
      );
    }
    // Varys's own runs end, and some agents' sessions take no messages: only `say` or `action`
    // follows then.
    const tellable = agent !== undefined && (await takesMessages());
    if (args.say === undefined && args.action === undefined && !tellable) {
      return text(
        "Give say or action: Varys can't message this session later, so only a spoken line or a run of Varys's own can follow.",
        true,
      );
    }
    const watch = await client.when({
      event,
      ...defined({ see: args.see, say: args.say, action: args.action, place: args.place }),
      ...(args.within_minutes === undefined ? {} : { withinMs: args.within_minutes * 60_000 }),
      ...(sendOk ? { sendOk } : {}),
      ...(tellable ? { agent } : {}),
      ...defined({ by: from }),
    });
    const until = clockTime(watch.until);
    const acts =
      watch.action === undefined
        ? ""
        : " When it happens, Varys does the action in a run of its own and says its answer.";
    const sends = !sendOk
      ? ""
      : watch.sendOk === true
        ? " The user said yes, so its one message goes out then without asking again; anything else, such as paying, is still asked."
        : " The user didn't say yes, so the message is asked out loud when it happens; don't ask them again now.";
    const told = tellable
      ? " This session gets a message when it happens; end your turn now instead of waiting."
      : "";
    const first =
      watch.see === undefined
        ? ""
        : " It looks once now too, so if it is already there, that comes in a minute or so.";
    return text(
      `Waiting for ${watch.event} until ${until}.${lookout(watch)}${first}${acts}${sends}${told}`,
    );
  },
});

const handoff = tool({
  name: "handoff",
  annotations: { title: "Hand a request to a project", readOnlyHint: false },
  description:
    "Run the user's request in one of their projects' folders instead of here, e.g. a question about its code or a PR. Its answer is said to the user when it comes.",
  args: z.object({
    project: z.string().min(1).describe("The project's name, as Varys listed it"),
    request: z
      .string()
      .min(1)
      .max(4000)
      .describe(
        'What the user asked, in their words, as their request to that chat, e.g. "Check the latest PR and tell me if it is green" (not "The user said: …"), with anything the project needs to know',
      ),
    same_chat: z
      .boolean()
      .optional()
      .describe(
        "True to put it in the user's own chat in the project (the open one, else their latest), when they ask for that or it carries on what they are doing there. Leave out for a task that stands on its own: it gets a new chat.",
      ),
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe(
        'Two to five plain words naming the chat in the user\'s list of sessions, e.g. "review the code quality" or "check the latest PR". Varys tells the chat apart by it.',
      ),
  }),
  audience: "own runs",
  notForCaller: "Only Varys's own runs hand requests on.",
  async run(args, client) {
    return text(
      await client.handOff({
        project: args.project,
        request: args.request,
        ...(args.same_chat === true ? { sameChat: true } : {}),
        name: args.name,
      }),
    );
  },
});

const openChat = tool({
  name: "open_chat",
  annotations: { title: "Open a chat in the Claude app", readOnlyHint: false },
  description:
    "Open a new chat for a job only computer use can do, which runs Varys starts can't use: in the user's Claude app, with the request typed in, which you then send for them. The user approves each app it uses there. Not for other work: handoff and tell reach the user's chats.",
  args: z.object({
    request: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .describe(
        'What the user asked, in their words, as their request to that chat, with what you already tried, e.g. "Read the address the location app shows for my sister. Its window couldn\'t be read through AppleScript, so use computer use."',
      ),
  }),
  audience: "own runs",
  notForCaller: "Only Varys's own runs open chats for the user.",
  async run(args, client) {
    return text(await client.openChat({ request: args.request }));
  },
});

const tell = tool({
  name: "tell",
  annotations: { title: "Pass words on to a session", readOnlyHint: false },
  description:
    "Pass the user's words on to one of their open agent sessions, e.g. information they want it to have. Its answer is said to the user when it comes. When the user names a chat, pass it with that name even if your background doesn't list it: Varys knows every open one, and if none fits it says which are open and whether that one has closed, so tell the user that instead of doing the job another way.",
  args: z.object({
    to: z
      .string()
      .min(1)
      .max(80)
      .describe("The session's name, as Varys listed it or as the user said it"),
    text: z
      .string()
      .max(4000)
      .describe("What to pass on, in the user's words; empty with talk when there is nothing yet"),
    talk: z
      .boolean()
      .optional()
      .describe(
        'True when the user wants to talk with that session directly, e.g. "let me talk to the website chat": what they say next goes straight to it, until they say "back to Varys"',
      ),
  }),
  audience: "own runs",
  notForCaller: "Only Varys's own runs pass messages on.",
  async run(args, client) {
    return text(await client.tell(args));
  },
});

/** Every tool, in the order agents see them. */
export const tools: readonly Tool[] = [
  say,
  look,
  now,
  use,
  screen,
  watch,
  ask,
  learn,
  checkin,
  emit,
  when,
  handoff,
  openChat,
  tell,
];

/** Whether a caller gets the tool. */
export function offeredTo(tool: Tool, userSession: boolean): boolean {
  switch (tool.audience) {
    case "everyone":
      return true;
    case "user sessions":
      return userSession;
    case "own runs":
      return !userSession;
  }
}

/** A tool as `tools/list` describes it. */
export function toolListing(tool: Tool): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
} {
  const { $schema: _, ...schema } = z.toJSONSchema(tool.args, {
    // What an agent sends, so an argument with a default is optional.
    io: "input",
    // Text lengths only guard against runaway input, and would cost tokens on every run.
    override: ({ jsonSchema }) => {
      delete jsonSchema.minLength;
      delete jsonSchema.maxLength;
    },
  });
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: { ...schema, additionalProperties: false },
    annotations: tool.annotations,
  };
}

/** Runs a tool call. Never throws: a failure is a result the agent reads. */
export async function callTool(
  client: ControlClient,
  name: unknown,
  args: unknown,
  caller: Caller,
): Promise<ToolResult> {
  const found = tools.find((each) => each.name === name);
  if (found === undefined) return text(`Unknown tool: ${String(name)}`, true);
  if (!offeredTo(found, caller.userSession)) {
    return text(found.notForCaller ?? `${found.name} isn't offered here.`, true);
  }
  try {
    return await found.run(args ?? {}, client, caller);
  } catch (error) {
    if (error instanceof z.ZodError) {
      // Named, so the agent can fix the argument and call again.
      const problems = error.issues.map((issue) =>
        issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`,
      );
      return text(`Invalid arguments: ${problems.join("; ")}`, true);
    }
    if (error instanceof NotRunningError) {
      // What to do next, as the agent would otherwise try other ways to reach the user.
      return text(
        "Varys isn't running, so this did nothing. Tell the user in your reply instead; they start Varys with `varys start`.",
        true,
      );
    }
    return text(errorMessage(error), true);
  }
}
