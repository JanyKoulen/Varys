import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spokenFailure } from "../agents/spoken-failure.js";
import type { EventBus, Unsubscribe } from "../core/event-bus.js";
import { placeOf, type VarysEvent } from "../core/events.js";
import type {
  Agent,
  AgentProgress,
  AgentReply,
  AgentRequest,
  AgentSession,
  FrameSource,
} from "../core/providers.js";
import { answerBlock, traceBlock } from "../core/trace.js";
import type { RecentEvents } from "../memory/recent-events.js";
import { createCooldowns, matchRoutines } from "./match.js";
import { routinePrompt } from "./prompt.js";
import type { Routine, Trigger } from "./routine.js";
import { runsWhen } from "./runs-when.js";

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

/** "08:30", on the computer's clock. */
function clockTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function frameDevice(routine: Routine, event: VarysEvent): string | undefined {
  if (routine.attachFrame === false) {
    return undefined;
  }
  if (routine.attachFrame.deviceId !== undefined) {
    return routine.attachFrame.deviceId;
  }
  return placeOf(event);
}

export function createRoutineRunner(options: RoutineRunnerOptions): RoutineRunner {
  const clock = options.now ?? Date.now;
  const cooldowns = createCooldowns(clock);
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
    const agent = options.agentFor(routine.agent)?.name ?? routine.agent ?? "the agent";
    const detail = error instanceof Error ? error.message : String(error);
    const reply: AgentReply = { ok: false, spoken: "", error: "crash", detail };
    return { routine, event, agent, reply, spoken: spokenFailure("crash", agent) };
  }

  async function handle(event: VarysEvent): Promise<RoutineRun[]> {
    if (event.type !== "schedule_tick") {
      options.recent.recordEvent(event);
    }
    const runs: RoutineRun[] = [];
    for (const routine of matchRoutines(event, options.routines())) {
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
      try {
        options.onFire?.(routine, event);
        // So "why did you say that?" or "why didn't you greet me?" can be answered, and the
        // user can be pointed at the file to change.
        options.recent.recordNote(
          `the routine "${routine.name}" ran, as it does ${runsWhen(routine.trigger)} (routines/${routine.name}.md)`,
        );
        const run = await runRoutine(routine, event).catch((error: unknown) =>
          crashed(routine, event, error),
        );
        const outcome = runOutcome(run);
        if (outcome !== undefined) {
          options.recent.recordNote(`the routine "${routine.name}" ${outcome}`);
        }
        runs.push(run);
        options.onRun?.(run);
      } finally {
        running.delete(routine.name);
      }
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
