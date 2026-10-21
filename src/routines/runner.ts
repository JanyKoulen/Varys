import { randomUUID } from "node:crypto";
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
  Delegate,
  FrameSource,
  ToolGrant,
} from "../core/providers.js";
import { createCooldowns, matchRoutines } from "./match.js";
import { delegatePrompt, routinePrompt, spokenFailure } from "./prompt.js";
import type { RecentEvents } from "./recent-events.js";
import type { Routine } from "./routine.js";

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
  onStart?: (routine: Routine, agent: string) => void;
  /** Forwards agent process start and tool calls. Set while timing a run. */
  onProgress?: (routine: Routine, progress: AgentProgress) => void;
  onRun?: (run: RoutineRun) => void;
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
    const runId = newRunId();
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
      const reply = await agent.run(request);
      let spoken = "";
      if (reply.ok) {
        spoken = reply.spoken;
      } else if (reply.error !== undefined) {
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
  };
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
  /** Logs when the agent process starts and uses its first tool, timed from the hand-off. */
  trace?: (line: string) => void;
  /** Told about every reply, e.g. to count its tokens. */
  onReply?: (reply: AgentReply) => void;
  now?: () => number;
  newRunId?: () => string;
}

/** A delegate that keeps the agent warm between hand-offs. */
export interface VoiceDelegate extends Delegate {
  /** Starts the agent ahead of the first hand-off, e.g. when a conversation opens. */
  warm(): void;
  /** Forgets the conversation so far; the next hand-off starts fresh. */
  reset(): Promise<void>;
}

/**
 * The `delegate` a live voice conversation uses to hand work to the agent. Requests close
 * together share one agent session, so follow-ups like "and the other one?" make sense. When
 * the agent supports it, that session's process stays running between hand-offs, so a
 * follow-up skips the agent's start-up.
 */
export function createDelegate(options: DelegateOptions): VoiceDelegate {
  const followUpMs = options.followUpMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  const newRunId = options.newRunId ?? randomUUID;
  const agent = options.agent;
  let session: { id: string; lastAt: number } | undefined;
  let warm: { session: AgentSession; used: boolean; idle?: NodeJS.Timeout } | undefined;

  const recent = () => session !== undefined && now() - session.lastAt <= followUpMs;

  const closeWarm = () => {
    if (warm === undefined) return;
    clearTimeout(warm.idle);
    void warm.session.close();
    warm = undefined;
  };

  /** Closes a warm agent nobody has used for a while, so it doesn't run forever. */
  const closeWhenIdle = () => {
    const current = warm;
    if (current === undefined) return;
    clearTimeout(current.idle);
    current.idle = setTimeout(() => {
      if (warm === current) closeWarm();
    }, followUpMs);
    current.idle.unref?.();
  };

  const openWarm = (): AgentSession | undefined => {
    if (agent.openSession === undefined) return undefined;
    // An unused warm agent is fine for any request; a used one only for a follow-up.
    if (warm?.session.alive === true && (!warm.used || recent())) return warm.session;
    closeWarm();
    if (!recent()) session = undefined;
    warm = {
      session: agent.openSession({
        runId: newRunId(),
        tools: options.tools,
        ...(session === undefined ? {} : { resumeSessionId: session.id }),
      }),
      used: false,
    };
    closeWhenIdle();
    return warm.session;
  };

  const progress = (resumed: boolean) => {
    if (options.trace === undefined) return undefined;
    const trace = options.trace;
    const handedAt = now();
    const elapsed = () => `+${((now() - handedAt) / 1000).toFixed(1)}s`;
    let sawTool = false;
    return (event: AgentProgress) => {
      if (event.type === "started") {
        trace(`agent ${elapsed()} started${resumed ? " (follow-up)" : ""}`);
      } else if (!sawTool) {
        sawTool = true;
        trace(`agent ${elapsed()} first tool ${event.name}`);
      }
    };
  };

  const runCold = (prompt: string, timeoutMs: number) => {
    const request: AgentRequest = {
      runId: newRunId(),
      prompt,
      tools: options.tools,
      persist: true,
      timeoutMs,
    };
    if (recent() && session !== undefined) {
      request.resumeSessionId = session.id;
    }
    const watch = progress(request.resumeSessionId !== undefined);
    if (watch !== undefined) request.onProgress = watch;
    return agent.run(request);
  };

  const delegate = async (task: string) => {
    const followUp = recent();
    const profile = followUp || options.profile === undefined ? undefined : await options.profile();
    const prompt = delegatePrompt(task, options.recent.digest(), profile);
    const timeoutMs = options.timeoutMs ?? 300_000;
    const live = openWarm();
    let reply: AgentReply | undefined;
    if (live !== undefined && warm !== undefined) {
      warm.used = true;
      const watch = progress(followUp);
      reply = await live.send({
        prompt,
        timeoutMs,
        ...(watch === undefined ? {} : { onProgress: watch }),
      });
      closeWhenIdle();
      // The warm agent died before answering: try once the usual way.
      if (!reply.ok && (reply.error === "crash" || reply.error === "unavailable")) {
        closeWarm();
        reply = undefined;
      }
    }
    reply ??= await runCold(prompt, timeoutMs);
    options.onReply?.(reply);
    if (reply.sessionId !== undefined) {
      session = { id: reply.sessionId, lastAt: now() };
    }
    const spoken = reply.ok
      ? reply.spoken
      : reply.error === undefined
        ? reply.spoken
        : spokenFailure(reply.error, agent.name);
    if (spoken !== "") {
      options.recent.recordSpoken(spoken);
    }
    return spoken;
  };

  return Object.assign(delegate, {
    warm: () => {
      openWarm();
    },
    reset: async () => {
      session = undefined;
      const current = warm;
      warm = undefined;
      if (current !== undefined) {
        clearTimeout(current.idle);
        await current.session.close();
      }
    },
  });
}
