import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spokenFailure } from "../agents/spoken-failure.js";
import { clockTime } from "../core/clock.js";
import type { EventBus, Unsubscribe } from "../core/event-bus.js";
import { placeOf, type VarysEvent } from "../core/events.js";
import type {
  Agent,
  AgentProgress,
  AgentReply,
  AgentRequest,
  FrameSource,
} from "../core/providers.js";
import { answerBlock, traceBlock } from "../core/trace.js";
import { errorMessage } from "../core/unknown.js";
import type { RecentEvents } from "../memory/recent-events.js";
import { createCooldowns, matchRoutines } from "./match.js";
import { routinePrompt } from "./prompt.js";
import type { Routine, Trigger } from "./routine.js";
import { runsWhen } from "./runs-when.js";
import { createWarmAgents, type WarmAgent } from "./warm-agents.js";

// Runs the user's routines: every event on the bus is matched against the loaded routines
// (match.ts), and each one that matches runs its agent with the routine's prompt (prompt.ts), a
// camera frame when it asks for one, and only the tools it was granted. What the agent replies is
// said out loud, or nothing when it says there is nothing worth saying.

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
  /**
   * Why a run failed, in a few plain words for the recent events, e.g. "Claude Code took longer
   * than the routine's timeout". Defaults to the agent's own detail.
   */
  explainFailure?: (reply: AgentReply, agent: string) => string;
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
  /** Runs every routine the event matches, all at once. */
  handle(event: VarysEvent): Promise<RoutineRun[]>;
  /**
   * Runs a routine that isn't one of the loaded ones, once, for an event that already happened:
   * no matching and no cooldown, e.g. what a wait was asked to do when it fires. `about` names
   * the run in the recent events. `runId` is the run's id, its VARYS_RUN, when the caller needs
   * to know it. Resolves once it has run.
   */
  runOnce(routine: Routine, event: VarysEvent, about: string, runId?: string): Promise<RoutineRun>;
  /** Handles every event published on the bus. */
  attach(bus: EventBus): Unsubscribe;
  /**
   * Starts the agent, with its tools loaded, for each routine that fires on `on`, so a run
   * that follows soon skips the start-up. Returns the names of the routines it got ready.
   */
  prepare(on: Trigger["on"]): string[];
  /**
   * Stops the routines running now and closes every agent `prepare` started; resolves once the
   * runs have ended. No routine starts after it.
   */
  close(): Promise<void>;
}

/**
 * What to say after a run: the agent's reply, or a short line on why it failed. An agent that
 * reports failure without an error can still have something to tell the user.
 */
function spokenFor(reply: AgentReply, agent: string): string {
  return reply.ok || reply.error === undefined
    ? reply.spoken
    : spokenFailure(reply.error, agent, reply.model);
}

/**
 * The cameras a routine's frame may come from, the first that has one: the one it names, else
 * the device that sent its event, such as a doorbell with its picture of who rang, then where
 * its event happened, else its own place, e.g. for a doorbell a smart home reports from nowhere
 * in particular.
 */
function frameDevices(routine: Routine, event: VarysEvent): string[] {
  if (routine.attachFrame === false) {
    return [];
  }
  if (routine.attachFrame.deviceId !== undefined) return [routine.attachFrame.deviceId];
  const sender = event.type === "custom" ? event.device : undefined;
  const where = placeOf(event) ?? routine.place;
  return [sender, where].filter((device) => device !== undefined);
}

export function createRoutineRunner(options: RoutineRunnerOptions): RoutineRunner {
  const clock = options.now ?? Date.now;
  const cooldowns = createCooldowns(clock);
  const newRunId = options.newRunId ?? randomUUID;
  const warm = createWarmAgents({ newRunId, waitMs: options.readyMs ?? 10 * 60_000 });
  /**
   * Stops the agents of runs in progress when Varys stops. They run in a process group of their
   * own, so Ctrl+C doesn't reach them: they would keep Varys from exiting until they finished.
   */
  const closing = new AbortController();
  /** Runs in progress, so closing can wait for them to end. */
  const handling = new Set<Promise<unknown>>();

  function prepare(on: Trigger["on"]): string[] {
    return options
      .routines()
      .filter((routine) => routine.enabled && routine.trigger.on === on && cooldowns.ready(routine))
      .filter((routine) => {
        const agent = options.agentFor(routine.agent);
        return agent !== undefined && warm.start(routine, agent);
      })
      .map((routine) => routine.name);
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

  /** `quiet` for a camera that may have no picture, such as a button's: another is tried. */
  async function captureFrame(
    deviceId: string,
    runId: string,
    quiet = false,
  ): Promise<{ path: string; release: () => Promise<void> } | undefined> {
    if (attach === undefined) {
      return undefined;
    }
    try {
      return await attach(deviceId, runId);
    } catch (error) {
      const message = errorMessage(error);
      if (!quiet) console.error(`could not capture a frame from ${deviceId}: ${message}`);
      return undefined;
    }
  }

  /** Asks the agent `prepare` started, if it is still alive; undefined to start one instead. */
  async function askStarted(
    started: WarmAgent,
    request: AgentRequest,
  ): Promise<AgentReply | undefined> {
    const reply = await started.session.send(
      {
        prompt: request.prompt,
        timeoutMs: request.timeoutMs,
        images: request.images,
        onProgress: request.onProgress,
      },
      closing.signal,
    );
    // One run per started agent: the next walk-in starts clean.
    void started.session.close();
    // The agent died before it answered: the caller tries once the usual way.
    return !reply.ok && (reply.error === "crash" || reply.error === "unavailable")
      ? undefined
      : reply;
  }

  async function runRoutine(
    routine: Routine,
    event: VarysEvent,
    givenRunId?: string,
  ): Promise<RoutineRun> {
    const agent = options.agentFor(routine.agent);
    if (agent === undefined) {
      return failedRun(routine, event, {
        ok: false,
        spoken: "",
        error: "unavailable",
        detail: `no agent named ${routine.agent ?? "(default)"} is configured`,
      });
    }

    options.onStart?.(routine, agent.name);
    // An agent started early has an id of its own, so a run whose id is given starts afresh.
    const started = givenRunId === undefined ? warm.take(routine, agent.name) : undefined;
    const runId = givenRunId ?? started?.runId ?? newRunId();
    let frame: Awaited<ReturnType<typeof captureFrame>>;
    const devices = frameDevices(routine, event);
    for (const [index, device] of devices.entries()) {
      frame = await captureFrame(device, runId, index < devices.length - 1);
      if (frame !== undefined) break;
    }
    try {
      const prompt = routinePrompt({
        routine,
        event,
        digest: options.recent.digest(),
        ...(options.profile === undefined ? {} : { profile: await options.profile() }),
        frameMissing: routine.attachFrame !== false && frame === undefined,
        situation: options.situation?.(event),
        asksAloud: agent.asksAloud === true,
      });
      const onProgress = options.onProgress;
      const request: AgentRequest = {
        runId,
        prompt,
        tools: routine.tools,
        persist: true,
        timeoutMs: routine.timeoutMs,
        ...(frame === undefined ? {} : { images: [frame.path] }),
        maxTurns: routine.maxTurns,
        model: routine.model,
        ...(onProgress === undefined
          ? {}
          : { onProgress: (progress: AgentProgress) => onProgress(routine, progress) }),
      };
      const startedAt = clock();
      const how = `${started === undefined ? "" : " (started early)"}${routine.model === undefined ? "" : `, model ${routine.model}`}`;
      options.record?.(traceBlock(`${routine.name}: asked ${agent.name}${how}`, prompt));
      const reply =
        (started === undefined ? undefined : await askStarted(started, request)) ??
        (await agent.run(request, closing.signal));
      options.record?.(answerBlock(`${routine.name}: ${agent.name}`, reply, startedAt, clock()));
      const run = {
        routine,
        event,
        agent: agent.name,
        reply,
        spoken: spokenFor(reply, agent.name),
      };
      if (run.spoken !== "") {
        options.recent.recordSpoken(run.spoken);
      }
      return run;
    } finally {
      // Frames are never kept after the run.
      await frame?.release();
    }
  }

  /** What became of a run that said nothing or failed; undefined when it spoke. */
  function runOutcome({ reply, agent, spoken }: RoutineRun): string | undefined {
    if (reply.ok || reply.error === undefined) {
      return spoken === "" ? "had nothing to say" : undefined;
    }
    if (reply.error === "cancelled") return "was stopped";
    const why = options.explainFailure?.(reply, agent) ?? reply.detail ?? reply.error;
    return `failed: ${why}`;
  }

  /**
   * Routines running now, by name, with whether a start was already turned away. A routine runs
   * once at a time, as Home Assistant's default `single` mode and a Kubernetes CronJob's
   * `Forbid` policy do: a walk-in seen twice, or a schedule that fires again before its last run
   * is done, would otherwise run two agents for one job and say two answers.
   */
  const running = new Map<string, { since: number; turnedAway: boolean }>();

  /** A run that threw instead of replying, e.g. an agent's process that couldn't be spawned. */
  function crashed(routine: Routine, event: VarysEvent, error: unknown): RoutineRun {
    const detail = errorMessage(error);
    return failedRun(routine, event, { ok: false, spoken: "", error: "crash", detail });
  }

  /** A run that never got an answer from the agent, with the line that says why. */
  function failedRun(routine: Routine, event: VarysEvent, reply: AgentReply): RoutineRun {
    const agent = options.agentFor(routine.agent)?.name ?? routine.agent ?? "the agent";
    return { routine, event, agent, reply, spoken: spokenFor(reply, agent) };
  }

  /** Keeps a run in `handling` until it ends. */
  async function tracked<T>(runs: Promise<T>): Promise<T> {
    handling.add(runs);
    try {
      return await runs;
    } finally {
      handling.delete(runs);
    }
  }

  async function handle(event: VarysEvent): Promise<RoutineRun[]> {
    if (closing.signal.aborted) return [];
    return tracked(runAll(event));
  }

  async function runOnce(
    routine: Routine,
    event: VarysEvent,
    about: string,
    runId?: string,
  ): Promise<RoutineRun> {
    if (closing.signal.aborted) {
      return failedRun(routine, event, {
        ok: false,
        spoken: "",
        error: "cancelled",
        detail: "Varys is stopping",
      });
    }
    return tracked(runOne(routine, event, about, `${about} ran`, runId));
  }

  /**
   * Runs one routine for an event, once it was let start. `about` names it in the recent events,
   * and `ran` is the note that it ran.
   */
  async function runOne(
    routine: Routine,
    event: VarysEvent,
    about: string,
    ran: string,
    runId?: string,
  ): Promise<RoutineRun> {
    try {
      options.onFire?.(routine, event);
      // So "why did you say that?" or "why didn't you greet me?" can be answered, and the
      // user can be pointed at what to change.
      options.recent.recordNote(ran);
      const run = await runRoutine(routine, event, runId).catch((error: unknown) =>
        crashed(routine, event, error),
      );
      const outcome = runOutcome(run);
      if (outcome !== undefined) {
        options.recent.recordNote(`${about} ${outcome}`);
      }
      options.onRun?.(run);
      return run;
    } finally {
      running.delete(routine.name);
    }
  }

  async function runAll(event: VarysEvent): Promise<RoutineRun[]> {
    if (event.type !== "schedule_tick") {
      options.recent.recordEvent(event);
    }
    const starting: Promise<RoutineRun>[] = [];
    for (const routine of matchRoutines(event, options.routines())) {
      if (closing.signal.aborted) break;
      const busy = running.get(routine.name);
      if (busy !== undefined) {
        // Said once per run, so a schedule that keeps firing doesn't fill the recent events.
        if (!busy.turnedAway) {
          busy.turnedAway = true;
          options.recent.recordNote(
            `the routine "${routine.name}" was still running from ${clockTime(busy.since)}, so it didn't start again`,
          );
        }
        continue;
      }
      if (!cooldowns.tryStart(routine)) {
        continue;
      }
      running.set(routine.name, { since: clock(), turnedAway: false });
      // All at once: a slow routine, such as a mail check, doesn't hold back a greeting for the
      // same event. What they say is spoken in turn, as each finishes.
      const about = `the routine "${routine.name}"`;
      starting.push(
        runOne(
          routine,
          event,
          about,
          `${about} ran, as it does ${runsWhen(routine.trigger)} (routines/${routine.name}.md)`,
        ),
      );
    }
    return Promise.all(starting);
  }

  return {
    handle,
    runOnce,
    attach(bus) {
      return bus.subscribeAll(async (event) => {
        await handle(event);
      });
    },
    prepare,
    async close() {
      closing.abort();
      await Promise.allSettled([...handling]);
      await warm.close();
    },
  };
}
