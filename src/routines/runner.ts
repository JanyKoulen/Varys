import { createHash, randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EventBus, Unsubscribe } from "../core/event-bus.js";
import type { VarysEvent } from "../core/events.js";
import type {
  Agent,
  AgentProgress,
  AgentReply,
  AgentRequest,
  AgentSession,
  FrameSource,
  ToolGrant,
} from "../core/providers.js";
import { traceBlock } from "../core/trace.js";
import type { DayBook } from "./day-session.js";
import { createCooldowns, matchRoutines } from "./match.js";
import { profileFileName, profileRules } from "./profile.js";
import { conversationPrompt, routinePrompt, spokenFailure } from "./prompt.js";
import type { RecentEvents } from "./recent-events.js";
import type { Routine, Trigger } from "./routine.js";

export interface RoutineRun {
  routine: Routine;
  event: VarysEvent;
  agent: string;
  reply: AgentReply;
  /** What to say: the agent's reply, a short failure line, or empty when there is nothing to say. */
  spoken: string;
}

export interface RoutineRunnerOptions {
  routines: () => readonly Routine[];
  /** Finds the agent for a routine's `agent` field; undefined asks for the default agent. */
  agentFor: (name: string | undefined) => Agent | undefined;
  recent: RecentEvents;
  /** Reads Varys's profile of the user, which every run gets in its prompt. */
  profile?: () => Promise<string>;
  framesDir: string;
  frames?: FrameSource;
  /** Saves a frame for a run. Defaults to writing the camera's JPEG into `framesDir` as is. */
  attachFrame?: FrameAttacher;
  /** Called the instant a routine fires, before the agent is looked up or started. */
  onFire?: (routine: Routine, event: VarysEvent) => void;
  /** What is going on as a routine runs that its agent should know, e.g. a conversation. */
  situation?: (event: VarysEvent) => string | undefined;
  onStart?: (routine: Routine, agent: string) => void;
  /** Forwards agent process start and tool calls. Set while timing a run. */
  onProgress?: (routine: Routine, progress: AgentProgress) => void;
  onRun?: (run: RoutineRun) => void;
  /** Told the full prompt and answer of every run, for the trace. */
  record?: (text: string) => void;
  /** How long an agent started by `prepare` waits for its routine before it is closed. */
  readyMs?: number;
  now?: () => number;
  newRunId?: () => string;
}

export type FrameAttacher = (
  deviceId: string,
  runId: string,
) => Promise<{ path: string; release: () => Promise<void> }>;

export interface RoutineRunner {
  /** Runs every routine the event matches, one after another. */
  handle(event: VarysEvent): Promise<RoutineRun[]>;
  /** Handles every event published on the bus. */
  attach(bus: EventBus): Unsubscribe;
  /**
   * Starts the agent, with its tools loaded, for each routine that fires on `on`, so a run
   * that follows soon skips the start-up. Returns the names of the routines it got ready.
   */
  prepare(on: Trigger["on"]): string[];
  /** Closes every agent `prepare` started. */
  close(): Promise<void>;
}

interface Ready {
  /** What the agent was started with; a routine edited since needs a fresh one. */
  key: string;
  runId: string;
  session: AgentSession;
  idle: NodeJS.Timeout;
}

/** The parts of a routine an agent process is started with. */
function sessionKey(routine: Routine, agent: string): string {
  return JSON.stringify([agent, routine.tools, routine.model, routine.maxTurns]);
}

function frameDevice(routine: Routine, event: VarysEvent): string | undefined {
  if (routine.attachFrame === false) {
    return undefined;
  }
  if (routine.attachFrame.deviceId !== undefined) {
    return routine.attachFrame.deviceId;
  }
  return "deviceId" in event ? event.deviceId : undefined;
}

export function createRoutineRunner(options: RoutineRunnerOptions): RoutineRunner {
  const cooldowns = createCooldowns(options.now);
  const newRunId = options.newRunId ?? randomUUID;
  const readyMs = options.readyMs ?? 10 * 60_000;
  const ready = new Map<string, Ready>();

  const dropReady = (name: string) => {
    const entry = ready.get(name);
    if (entry === undefined) return;
    ready.delete(name);
    clearTimeout(entry.idle);
    void entry.session.close();
  };

  function prepare(on: Trigger["on"]): string[] {
    const started: string[] = [];
    for (const routine of options.routines()) {
      if (!routine.enabled || routine.trigger.on !== on || !cooldowns.ready(routine)) continue;
      const agent = options.agentFor(routine.agent);
      if (agent?.openSession === undefined) continue;
      const key = sessionKey(routine, agent.name);
      const current = ready.get(routine.name);
      if (current?.key === key && current.session.alive) {
        current.idle.refresh();
        continue;
      }
      dropReady(routine.name);
      const runId = newRunId();
      const session = agent.openSession({
        runId,
        tools: routine.tools,
        ...(routine.model === undefined ? {} : { model: routine.model }),
        ...(routine.maxTurns === undefined ? {} : { maxTurns: routine.maxTurns }),
      });
      const idle = setTimeout(() => {
        if (ready.get(routine.name)?.session === session) dropReady(routine.name);
      }, readyMs);
      idle.unref?.();
      ready.set(routine.name, { key, runId, session, idle });
      started.push(routine.name);
    }
    return started;
  }

  /** Takes the agent `prepare` started for this routine, if it is still usable. */
  function takeReady(routine: Routine, agent: string): Ready | undefined {
    const entry = ready.get(routine.name);
    if (entry === undefined) return undefined;
    ready.delete(routine.name);
    clearTimeout(entry.idle);
    if (entry.key !== sessionKey(routine, agent) || !entry.session.alive) {
      void entry.session.close();
      return undefined;
    }
    return entry;
  }

  const frames = options.frames;
  const attach: FrameAttacher | undefined =
    options.attachFrame ??
    (frames === undefined
      ? undefined
      : async (deviceId, runId) => {
          const path = join(options.framesDir, `${runId}.jpg`);
          await writeFile(path, await frames.latestFrame(deviceId), { mode: 0o600 });
          return { path, release: () => rm(path, { force: true }) };
        });

  async function captureFrame(
    deviceId: string,
    runId: string,
  ): Promise<{ path: string; release: () => Promise<void> } | undefined> {
    if (attach === undefined) {
      return undefined;
    }
    try {
      return await attach(deviceId, runId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`could not capture a frame from ${deviceId}: ${message}`);
      return undefined;
    }
  }

  async function runRoutine(routine: Routine, event: VarysEvent): Promise<RoutineRun> {
    const agent = options.agentFor(routine.agent);
    const agentName = agent?.name ?? routine.agent ?? "the agent";
    if (agent === undefined) {
      const reply: AgentReply = {
        ok: false,
        spoken: "",
        error: "unavailable",
        detail: `no agent named ${routine.agent ?? "(default)"} is configured`,
      };
      return {
        routine,
        event,
        agent: agentName,
        reply,
        spoken: spokenFailure("unavailable", agentName),
      };
    }

    options.onStart?.(routine, agent.name);
    const warm = takeReady(routine, agent.name);
    const runId = warm?.runId ?? newRunId();
    const device = frameDevice(routine, event);
    const frame = device === undefined ? undefined : await captureFrame(device, runId);
    try {
      const request: AgentRequest = {
        runId,
        prompt: routinePrompt({
          routine,
          event,
          digest: options.recent.digest(),
          ...(options.profile === undefined ? {} : { profile: await options.profile() }),
          frameMissing: device !== undefined && frame === undefined,
          situation: options.situation?.(event),
        }),
        tools: routine.tools,
        persist: true,
        timeoutMs: routine.timeoutMs,
      };
      if (frame !== undefined) {
        request.images = [frame.path];
      }
      if (routine.maxTurns !== undefined) {
        request.maxTurns = routine.maxTurns;
      }
      if (routine.model !== undefined) {
        request.model = routine.model;
      }
      if (options.onProgress !== undefined) {
        const report = options.onProgress;
        request.onProgress = (progress) => report(routine, progress);
      }
      const clock = options.now ?? Date.now;
      const startedAt = clock();
      options.record?.(
        traceBlock(
          `${routine.name}: asked ${agent.name}${warm === undefined ? "" : " (started early)"}${request.model === undefined ? "" : `, model ${request.model}`}`,
          request.prompt,
        ),
      );
      let reply: AgentReply | undefined;
      if (warm !== undefined) {
        reply = await warm.session.send({
          prompt: request.prompt,
          timeoutMs: request.timeoutMs,
          ...(request.images === undefined ? {} : { images: request.images }),
          ...(request.onProgress === undefined ? {} : { onProgress: request.onProgress }),
        });
        // One run per started agent: the next walk-in starts clean.
        void warm.session.close();
        // The agent died before it answered: try once the usual way.
        if (!reply.ok && (reply.error === "crash" || reply.error === "unavailable")) {
          reply = undefined;
        }
      }
      reply ??= await agent.run(request);
      options.record?.(answerBlock(`${routine.name}: ${agent.name}`, reply, startedAt, clock()));
      let spoken = "";
      if (reply.ok || reply.error === undefined) {
        // An agent reporting failure can still have something to tell the user.
        spoken = reply.spoken;
      } else {
        spoken = spokenFailure(reply.error, agent.name);
      }
      if (spoken !== "") {
        options.recent.recordSpoken(spoken);
      }
      return { routine, event, agent: agent.name, reply, spoken };
    } finally {
      if (frame !== undefined) {
        // Frames are never kept after the run.
        await frame.release();
      }
    }
  }

  async function handle(event: VarysEvent): Promise<RoutineRun[]> {
    if (event.type !== "schedule_tick") {
      options.recent.recordEvent(event);
    }
    const runs: RoutineRun[] = [];
    for (const routine of matchRoutines(event, options.routines())) {
      if (!cooldowns.tryStart(routine)) {
        continue;
      }
      options.onFire?.(routine, event);
      const run = await runRoutine(routine, event);
      runs.push(run);
      options.onRun?.(run);
    }
    return runs;
  }

  return {
    handle,
    attach(bus) {
      return bus.subscribeAll(async (event) => {
        await handle(event);
      });
    },
    prepare,
    async close() {
      const entries = [...ready.values()];
      ready.clear();
      for (const entry of entries) clearTimeout(entry.idle);
      await Promise.all(entries.map((entry) => entry.session.close()));
    },
  };
}

/** The agent's whole answer, for the trace. */
function answerBlock(who: string, reply: AgentReply, startedAt: number, at: number): string {
  const seconds = ((at - startedAt) / 1000).toFixed(1);
  // ok false with no error is the agent choosing to say nothing, e.g. the quiet last turn.
  const outcome = reply.ok
    ? "answered"
    : reply.error === undefined
      ? "kept quiet"
      : `failed (${reply.error})`;
  const body = [reply.spoken === "" ? "(nothing to say)" : reply.spoken];
  if (reply.detail !== undefined && reply.detail !== "") body.push(`detail: ${reply.detail}`);
  if (reply.sessionId !== undefined) body.push(`session: ${reply.sessionId}`);
  return traceBlock(`${who} ${outcome} after ${seconds}s`, body.join("\n"));
}

export interface DelegateOptions {
  agent: Agent;
  /** What the agent may use for spoken requests. Keep this small: speech is easy to fake. */
  tools: ToolGrant[];
  recent: RecentEvents;
  /** Reads Varys's profile of the user, which each new agent session gets in its prompt. */
  profile?: () => Promise<string>;
  timeoutMs?: number;
  /** A request within this time of the previous one continues the same agent session. */
  followUpMs?: number;
  /**
   * Keeps one session for the whole day: every request that day continues it, after any pause
   * and across restarts of Varys, and the next day starts a new one. Without it, a request
   * continues the session only within `followUpMs` of the last.
   */
  day?: DayBook;
  /**
   * How long an agent process kept running between requests waits unused before it closes:
   * `followUpMs`, or half an hour with `day`.
   */
  keepWarmMs?: number;
  /**
   * With `day`: once a conversation ends and the session holds more than this many tokens, the
   * agent shortens it in place, so a long day doesn't make every request slower and dearer.
   */
  compactAboveTokens?: number;
  /** Logs when the agent process starts and each tool it uses, timed from the hand-off. */
  trace?: (line: string) => void;
  /** Told the full prompt and answer of every hand-off, for the trace. */
  record?: (text: string) => void;
  /**
   * What is going on in the place, e.g. its shelf, given to each new session with the profile.
   * For a follow-up, only what changed since it was last given ("" for nothing new), so a session
   * the user opened mid-conversation is known without the whole note again.
   */
  background?: (followUp: boolean) => string;
  /** Told about every reply, e.g. to count its tokens. */
  onReply?: (reply: AgentReply) => void;
  /**
   * What the agent says in a turn it starts by itself, e.g. once work it left running in the
   * background is done, or to answer words added just as its answer ended.
   */
  onUnprompted?: (spoken: string) => void;
  now?: () => number;
  newRunId?: () => string;
}

/** A delegate that keeps the agent warm between hand-offs. */
export interface VoiceDelegate {
  /**
   * Gives the agent the user's words and resolves with its answer to say. The answer also goes
   * to `onText` as it is written. Once `signal` aborts the agent stops and this resolves.
   */
  (
    words: string,
    onText?: (text: string) => void,
    signal?: AbortSignal,
    /** Told each tool the agent uses, e.g. to say what it is doing. */
    onTool?: (name: string, input?: string) => void,
  ): Promise<string>;
  /** Starts the agent ahead of the first hand-off, e.g. when a conversation opens. */
  warm(): void;
  /** Forgets the conversation so far; the next hand-off starts fresh. */
  reset(): Promise<void>;
  /** The agent session the conversation runs in, once the agent has said. */
  sessionId(): string | undefined;
  /**
   * Adds the user's words to the request the agent is working on, so its answer covers them
   * too. False when it is working on none, or can't take words mid-request.
   */
  steer(words: string): boolean;
  /** The next request continues this session, e.g. the user's own chat in a project. */
  continueFrom(sessionId: string): Promise<void>;
  /**
   * Once a conversation has ended, asks the agent to keep what it learned about the user in
   * the profile. Says nothing; does nothing if there was no request since the last time.
   */
  remember(): Promise<void>;
}

/** Words the user said while the agent was working on their request. */
export function addedPrompt(words: string): string {
  return [
    `While you work on this, the user added, out loud: "${words}"`,
    "Take it into account in what you are doing, and answer it in the same reply.",
  ].join("\n");
}

/** The last turn of a conversation: keep what is worth keeping, say nothing. */
export const rememberPrompt = [
  "The voice conversation with the user has ended. Look back over it. If you learned something",
  'lasting that the next conversation should know, such as who someone is ("my sister" is',
  "Sam Lee in Contacts), a place, a preference or what they are working on, update",
  `memory/${profileFileName} now. If not, change nothing. What is still open for another day,`,
  "such as something they asked you to come back to, can be one short dated line there: that",
  "is all of today that the next day's conversation starts with.",
  profileRules,
  "Either way, finish with ok set to false and nothing to say: the user won't hear this turn.",
].join("\n");

/** A follow-up gets the full rules again after this many brief turns. */
const fullRulesEvery = 8;

/**
 * What a shortened day's session keeps: the day as a diary, so "the song from this morning"
 * still makes sense after it.
 */
export const compactFocus = [
  "This is the user's spoken conversation with Varys today. Keep it as a short diary: what they",
  "asked and what came of it, anything still open, and the names, places and preferences they",
  "used. Leave out tool output and page contents.",
].join(" ");

/** About where shortening pays: the session is then several times the size it starts at. */
const defaultCompactAboveTokens = 60_000;

/** A short mark of a text, to tell whether it changed without keeping it. */
function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** An agent process kept running for the conversation, so a request skips its start-up. */
interface WarmAgent {
  session: AgentSession;
  used: boolean;
  /** Opened to carry on an earlier session. */
  resumes: boolean;
  idle?: NodeJS.Timeout;
  /** Turns sent and not answered yet, in order: the first is the one it is working on. */
  turns: { remember: boolean; reply: Promise<AgentReply> }[];
  /** Let go of, e.g. for a fresh start: it closes once the turns it has are answered. */
  retired: boolean;
}

/** The reply, or undefined once `signal` aborts first. */
function unlessAborted(
  reply: Promise<AgentReply>,
  signal: AbortSignal | undefined,
): Promise<AgentReply | undefined> {
  if (signal === undefined) return reply;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    void reply.then(
      (answer) => {
        signal.removeEventListener("abort", onAbort);
        resolve(answer);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(undefined);
      },
    );
  });
}

/**
 * Claude's side of a voice conversation: what the user says goes to the agent word for word,
 * and its answer is spoken as written. Requests close together share one agent session, so
 * follow-ups like "and the other one?" make sense; with `day`, every request of the day does.
 * When the agent supports it, that session's process stays running between hand-offs, so a
 * request skips the agent's start-up.
 *
 * Varys never stops a request on its own. One that comes while the agent is still working on
 * another joins it, so one answer covers both, or waits its turn in the same session. A fresh
 * start leaves the request it was working on to finish, and its answer is still said.
 */

export function createDelegate(options: DelegateOptions): VoiceDelegate {
  const followUpMs = options.followUpMs ?? 10 * 60_000;
  const day = options.day;
  const keepWarmMs = options.keepWarmMs ?? (day === undefined ? followUpMs : 30 * 60_000);
  const compactAbove =
    day === undefined ? undefined : (options.compactAboveTokens ?? defaultCompactAboveTokens);
  const now = options.now ?? Date.now;
  const newRunId = options.newRunId ?? randomUUID;
  const agent = options.agent;
  let session: { id: string; lastAt: number } | undefined;
  /** The running agent process the next request goes to. */
  let warm: WarmAgent | undefined;
  /**
   * Counts fresh starts and moves to another session. A request that was running across one
   * is still answered, but the conversation doesn't go back to its session.
   */
  let generation = 0;
  /**
   * The session that was given the conversation's full rules, turns since then, and the
   * profile it was given last.
   */
  let ruled: { id: string; briefTurns: number; profile?: string } | undefined;
  /** How much the session held after its last turn, in tokens, when the agent said. */
  let context: { id: string; tokens: number } | undefined;
  /** A session the agent couldn't shorten: it isn't asked again. */
  let cantCompact: string | undefined;
  /** Shortening the session, until it is done or a request needs the session. */
  let compacting: AbortController | undefined;

  // Today's conversation, as an earlier run of Varys left it.
  const saved = day?.saved();
  if (
    day !== undefined &&
    saved !== undefined &&
    saved.agent === agent.name &&
    saved.day === day.dayOf(now())
  ) {
    session = { id: saved.sessionId, lastAt: now() };
    if (saved.briefTurns !== undefined) {
      ruled = {
        id: saved.sessionId,
        briefTurns: saved.briefTurns,
        ...(saved.profile === undefined ? {} : { profile: saved.profile }),
      };
    }
    if (saved.contextTokens !== undefined) {
      context = { id: saved.sessionId, tokens: saved.contextTokens };
    }
  }

  /** Writes down today's conversation, so a restart of Varys carries on with it. */
  const saveDay = () => {
    if (day === undefined || session === undefined) return;
    const id = session.id;
    day.save({
      day: day.dayOf(session.lastAt),
      agent: agent.name,
      sessionId: id,
      ...(ruled?.id === id
        ? {
            briefTurns: ruled.briefTurns,
            ...(ruled.profile === undefined ? {} : { profile: ruled.profile }),
          }
        : {}),
      ...(context?.id === id ? { contextTokens: context.tokens } : {}),
    });
  };

  /** Whether a request now continues the session: a follow-up, or the same day's. */
  const recent = () => {
    if (session === undefined) return false;
    const at = now();
    if (at - session.lastAt <= followUpMs) return true;
    return day !== undefined && day.dayOf(at) === day.dayOf(session.lastAt);
  };

  /** Stops shortening the session, so a request can have it. */
  const stopCompacting = () => {
    compacting?.abort();
    compacting = undefined;
  };

  /**
   * Lets go of a warm agent. One still working isn't stopped: the requests it has are answered
   * as usual, and it closes after the last.
   */
  const retire = async (entry: WarmAgent): Promise<void> => {
    if (warm === entry) warm = undefined;
    clearTimeout(entry.idle);
    if (entry.retired) return;
    entry.retired = true;
    if (entry.turns.length === 0) await entry.session.close();
  };

  /** Closes a warm agent nobody has used for a while, so it doesn't run forever. */
  const closeWhenIdle = (entry: WarmAgent) => {
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => {
      void retire(entry);
    }, keepWarmMs);
    entry.idle.unref?.();
  };

  const openWarm = (): WarmAgent | undefined => {
    if (agent.openSession === undefined) return undefined;
    const current = warm;
    if (current?.session.alive === true) {
      // Still working on a request: the next one waits its turn in the same session, where it
      // knows what came before, rather than closing it and throwing that work away.
      if (current.turns.length > 0) return current;
      // A fresh warm agent is fine for any request; one that knows a session only for the
      // requests that continue it.
      if ((!current.used && !current.resumes) || recent()) return current;
    }
    if (current !== undefined) void retire(current);
    if (!recent()) session = undefined;
    const entry: WarmAgent = {
      session: agent.openSession({
        runId: newRunId(),
        tools: options.tools,
        ...(session === undefined ? {} : { resumeSessionId: session.id }),
        onUnprompted: (reply) => {
          options.record?.(answerBlock(`${agent.name}, by itself`, reply, now(), now()));
          options.onReply?.(reply);
          const spoken = reply.ok || reply.error === undefined ? reply.spoken : "";
          if (spoken === "") return;
          options.recent.recordSpoken(spoken);
          options.onUnprompted?.(spoken);
        },
      }),
      used: false,
      resumes: session !== undefined,
      turns: [],
      retired: false,
    };
    warm = entry;
    closeWhenIdle(entry);
    return entry;
  };

  const progress = (resumed: boolean, onTool?: (name: string, input?: string) => void) => {
    if (options.trace === undefined && onTool === undefined) return undefined;
    const trace = options.trace ?? (() => {});
    const handedAt = now();
    const elapsed = () => `+${((now() - handedAt) / 1000).toFixed(1)}s`;
    let sawTool = false;
    return (event: AgentProgress) => {
      if (event.type === "started") {
        trace(`agent ${elapsed()} started${resumed ? " (follow-up)" : ""}`);
        return;
      }
      const input = event.input === undefined ? "" : `: ${event.input}`;
      trace(`agent ${elapsed()} ${sawTool ? "tool" : "first tool"} ${event.name}${input}`);
      sawTool = true;
      // Finding a tool or writing the reply says nothing about what the task is doing.
      if (event.name !== "ToolSearch" && event.name !== "StructuredOutput") {
        onTool?.(event.name, event.input);
      }
    };
  };

  const runCold = (
    prompt: string,
    timeoutMs: number,
    onText?: (text: string) => void,
    signal?: AbortSignal,
    onTool?: (name: string, input?: string) => void,
  ) => {
    const request: AgentRequest = {
      runId: newRunId(),
      prompt,
      tools: options.tools,
      persist: true,
      timeoutMs,
      ...(onText === undefined ? {} : { onText }),
    };
    if (recent() && session !== undefined) {
      request.resumeSessionId = session.id;
    }
    const watch = progress(request.resumeSessionId !== undefined, onTool);
    if (watch !== undefined) request.onProgress = watch;
    return agent.run(request, signal);
  };

  /** Requests since the last look back at the conversation. */
  let unremembered = 0;
  /** When the last answer was recorded: a follow-up's digest only has what came after. */
  let answeredAt: Date | undefined;

  /**
   * Adds the user's words to the request the warm agent is working on, so its answer covers
   * them. Not to the last look back at a conversation, whose answer nobody hears.
   */
  const steerInto = (entry: WarmAgent, words: string): boolean => {
    const working = entry.turns[0];
    const live = entry.session;
    if (working === undefined || working.remember || live.steer === undefined || !live.alive) {
      return false;
    }
    const added = live.steer(addedPrompt(words));
    if (added) {
      unremembered += 1;
      options.record?.(traceBlock(`added to ${agent.name}'s request`, words));
    }
    return added;
  };

  /**
   * A request that comes while the agent works on another joins that one: its answer, said to
   * whoever asked first, covers both. Resolves once that answer is in. False when the words
   * need a turn of their own: nothing is running, the agent can't take words mid-request, or
   * it died before it got to them.
   */
  const join = async (words: string, signal: AbortSignal | undefined): Promise<boolean> => {
    const entry = warm;
    const working = entry?.turns[0];
    if (entry === undefined || working === undefined || !steerInto(entry, words)) return false;
    const reply = await unlessAborted(working.reply, signal);
    if (reply === undefined) return true;
    return reply.ok || (reply.error !== "crash" && reply.error !== "unavailable");
  };

  /**
   * Sends one prompt in the conversation's session, warm if it can, and returns the reply, and
   * whether the conversation is still in that session. `onText` gets the answer while it is
   * written, when the agent streams it.
   */
  const send = async (
    prompt: string,
    followUp: boolean,
    onText?: (text: string) => void,
    signal?: AbortSignal,
    onTool?: (name: string, input?: string) => void,
    remember = false,
  ): Promise<{ reply: AgentReply; current: boolean }> => {
    const timeoutMs = options.timeoutMs ?? 300_000;
    const asked = generation;
    const live = openWarm();
    const startedAt = now();
    const queued = live !== undefined && live.turns.length > 0;
    options.record?.(
      traceBlock(
        `asked ${agent.name}${followUp ? " (follow-up)" : ""}${live === undefined ? "" : " in its warm session"}${queued ? ", after the request it is working on" : ""}`,
        prompt,
      ),
    );
    let reply: AgentReply | undefined;
    if (live !== undefined) {
      live.used = true;
      const watch = progress(followUp, onTool);
      let wrote = false;
      const pending = live.session.send(
        {
          prompt,
          timeoutMs,
          ...(watch === undefined ? {} : { onProgress: watch }),
          ...(onText === undefined
            ? {}
            : {
                onText: (text: string) => {
                  wrote = true;
                  onText(text);
                },
              }),
        },
        signal,
      );
      const turn = { remember, reply: pending };
      live.turns.push(turn);
      try {
        reply = await pending;
      } finally {
        live.turns.splice(live.turns.indexOf(turn), 1);
        if (live.retired && live.turns.length === 0) void live.session.close();
      }
      if (warm === live) closeWhenIdle(live);
      // The warm agent died before answering: try once the usual way, unless part of its
      // answer was already said.
      if (
        !reply.ok &&
        !wrote &&
        signal?.aborted !== true &&
        (reply.error === "crash" || reply.error === "unavailable")
      ) {
        void retire(live);
        reply = undefined;
      }
    }
    reply ??= await runCold(prompt, timeoutMs, onText, signal, onTool);
    options.record?.(answerBlock(agent.name, reply, startedAt, now()));
    options.onReply?.(reply);
    const current = asked === generation;
    if (current && reply.sessionId !== undefined) {
      session = { id: reply.sessionId, lastAt: now() };
      if (reply.contextTokens !== undefined) {
        context = { id: reply.sessionId, tokens: reply.contextTokens };
      }
    }
    return { reply, current };
  };

  /**
   * Once a conversation is over, shortens a day's session that has grown past its limit, so
   * the next request reads a summary of the day instead of all of it. A request that comes
   * meanwhile stops it; it is tried again when the next conversation ends.
   */
  const compactIfLarge = async (): Promise<void> => {
    const limit = compactAbove;
    const live = warm;
    const id = session?.id;
    if (limit === undefined || id === undefined || compacting !== undefined) return;
    if (context?.id !== id || context.tokens <= limit || cantCompact === id) return;
    // Only the process that holds this session, with nothing left to answer.
    if (live === undefined || live.retired || !live.session.alive) return;
    if ((!live.used && !live.resumes) || live.turns.length > 0 || !recent()) return;
    const compact = live.session.compact?.bind(live.session);
    if (compact === undefined) return;
    const controller = new AbortController();
    compacting = controller;
    const before = context.tokens;
    const startedAt = now();
    options.record?.(
      traceBlock(
        `asked ${agent.name} to shorten today's session`,
        `It holds about ${Math.round(before / 1000)}k tokens, over the ${Math.round(limit / 1000)}k limit.`,
      ),
    );
    let done = false;
    try {
      done = await compact(compactFocus, controller.signal);
    } finally {
      if (compacting === controller) compacting = undefined;
    }
    const seconds = ((now() - startedAt) / 1000).toFixed(1);
    if (controller.signal.aborted) {
      options.record?.(`stopped shortening today's session after ${seconds}s: a request came`);
      return;
    }
    if (!done) {
      // The agent answered and didn't: it isn't asked again today. One that ended meanwhile
      // can be, by the process that holds the session next.
      if (live.session.alive) cantCompact = id;
      options.record?.(`${agent.name} didn't shorten today's session (${seconds}s)`);
      return;
    }
    options.record?.(`${agent.name} shortened today's session after ${seconds}s`);
    if (session?.id !== id) return;
    // The summary may not have kept the rules or the profile: the next request gets them again.
    ruled = undefined;
    context = undefined;
    saveDay();
  };

  const delegate = async (
    words: string,
    onText?: (text: string) => void,
    signal?: AbortSignal,
    onTool?: (name: string, input?: string) => void,
  ) => {
    // Called off before it began: there is nothing to do or say.
    if (signal?.aborted === true) return "";
    stopCompacting();
    // Already working on a request in this conversation: these words join it, and its answer,
    // said to whoever asked it, covers them too. Nothing more to say here.
    if (await join(words, signal)) return "";
    const followUp = recent();
    // The session has had the rules, the profile and the background: a follow-up carries only
    // the words, a reminder and what is new. Now and then it gets the full rules again.
    const known = followUp && session !== undefined && ruled?.id === session.id ? ruled : undefined;
    const brief = known !== undefined && known.briefTurns < fullRulesEvery;
    const profile = options.profile === undefined ? undefined : await options.profile();
    const profileMark = profile === undefined ? undefined : fingerprint(profile);
    // Given again only when it changed outside the session, e.g. edited by hand.
    const giveProfile = profile !== undefined && known?.profile !== profileMark;
    const prompt = conversationPrompt(
      words,
      options.recent.digest(
        known !== undefined && answeredAt !== undefined ? { since: answeredAt } : {},
      ),
      giveProfile ? profile : undefined,
      options.background?.(known !== undefined),
      { brief },
    );
    unremembered += 1;
    const { reply, current } = await send(prompt, followUp, onText, signal, onTool);
    if (current && reply.sessionId !== undefined) {
      const given = giveProfile ? profileMark : known?.profile;
      ruled = {
        id: reply.sessionId,
        briefTurns: brief && known?.id === reply.sessionId ? known.briefTurns + 1 : 0,
        ...(given === undefined ? {} : { profile: given }),
      };
      saveDay();
    }
    // A request stopped without a word from the agent has nothing to say: when the user asked
    // for the stop, Varys has already said so.
    const spoken = reply.ok
      ? reply.spoken
      : reply.error === undefined
        ? reply.spoken
        : spokenFailure(reply.error, agent.name);
    if (spoken !== "") {
      options.recent.recordSpoken(spoken);
    }
    if (current) answeredAt = new Date(now());
    return spoken;
  };

  return Object.assign(delegate, {
    warm: () => {
      // The user is about to talk: the session is theirs again.
      stopCompacting();
      openWarm();
    },
    remember: async () => {
      // Only the conversation's own session knows what was said.
      const sameSession = recent() || (warm?.used === true && warm.session.alive);
      if (unremembered > 0 && sameSession) {
        unremembered = 0;
        await send(rememberPrompt, true, undefined, undefined, undefined, true);
        // The session wrote the profile itself: it doesn't need it given again.
        if (options.profile !== undefined && ruled !== undefined && ruled.id === session?.id) {
          ruled = { ...ruled, profile: fingerprint(await options.profile()) };
        }
        saveDay();
      }
      await compactIfLarge();
    },
    sessionId: () => session?.id,
    steer: (words: string) => warm !== undefined && steerInto(warm, words),
    continueFrom: async (id: string) => {
      if (session?.id === id) {
        session.lastAt = now();
        return;
      }
      stopCompacting();
      // A warm agent runs another session: the next request opens one that resumes `id`.
      generation += 1;
      const current = warm;
      if (current !== undefined) await retire(current);
      session = { id, lastAt: now() };
    },
    reset: async () => {
      stopCompacting();
      generation += 1;
      session = undefined;
      const current = warm;
      // A warm agent nobody has talked to yet knows nothing of the old session: the fresh
      // request uses it, and skips the agent's start-up.
      if (current !== undefined && !current.used && !current.resumes && current.session.alive) {
        return;
      }
      if (current !== undefined) await retire(current);
    },
  });
}
