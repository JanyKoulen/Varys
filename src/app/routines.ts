import { join } from "node:path";
import type { AgentKind } from "../agents/kind.js";
import { agentLabel, noAgentId } from "../agents/kinds.js";
import { failureMessage } from "../chats/agent-messages.js";
import type { ConversationLog } from "../conversation/conversation-log.js";
import type { EventBus } from "../core/event-bus.js";
import { placeOf, type VarysEvent } from "../core/events.js";
import type { VarysPaths } from "../core/paths.js";
import type { Agent, AgentProgress, AgentReply, FrameSource } from "../core/providers.js";
import { profileFileName, readProfile } from "../memory/profile.js";
import type { RecentEvents } from "../memory/recent-events.js";
import type { Shelf } from "../memory/shelf.js";
import { loadRoutines } from "../routines/load.js";
import type { Routine } from "../routines/routine.js";
import {
  createRoutineRunner,
  type FrameAttacher,
  type RoutineRun,
  type RoutineRunner,
} from "../routines/runner.js";
import { createScheduler, type Scheduler } from "../routines/schedule.js";
import { createScheduleBook, scheduleBookFile } from "../routines/schedule-book.js";
import type { ActivityDetail } from "../server/activity.js";
import type { AppConfig } from "../setup/config.js";

// The user's routines: read from their folder every few seconds, fired by the events and
// schedules they name, and run with their agent. A routine's greeting and what its agent answers
// are said where the user is; each run goes on the shelf, and with --verbose every step of it is
// logged, timed from when it fired.

/** Told to a routine that runs while the user is already talking with Varys. */
const alreadyTalking =
  "The user is already talking with Varys right now and has been greeted. Don't greet or " +
  "welcome them again: say only what is new and worth hearing, briefly, or set ok to false " +
  "if nothing is.";

export interface RoutinesParts {
  paths: VarysPaths;
  config: AppConfig;
  kinds: readonly AgentKind[];
  agents: Record<string, Agent>;
  bus: Pick<EventBus, "publish">;
  frames: FrameSource;
  attachFrame?: FrameAttacher;
  /** The live picture of every place, as the `now` tool gives it, for each run. */
  room?: () => string;
  /** The user is in a conversation with Varys on some device right now. */
  talkingNow: () => boolean;
  recent: RecentEvents;
  shelf: Pick<Shelf, "task">;
  conversation: Pick<ConversationLog, "add">;
  speak: (text: string, deviceId?: string) => Promise<void>;
  /** Where to say something about what happened in a place: where the user is, if Varys knows. */
  nearUser: (place: string | undefined) => string | undefined;
  /** Counts a run that reached the agent, and logs it with a way to reopen its session. */
  ran: (agent: string, reply: AgentReply, line: string) => void;
  onLogin?: (agent: string, ok: boolean) => void;
  log: (line: string, detail?: ActivityDetail) => void;
  record: (text: string) => void;
  /** With --verbose, log fired, agent started, each tool, each say and finished. */
  traceRoutines?: boolean;
  now: () => Date;
}

export interface Routines {
  list(): readonly Routine[];
  /** Reads the routines folder again, logging what changed and what was skipped. */
  refresh(): Promise<void>;
  /** A step of the routine running now, timed from when it fired. */
  trace(moment: string): void;
  runner: RoutineRunner;
  scheduler: Scheduler;
}

export function createRoutines(parts: RoutinesParts): Routines {
  const { kinds, shelf, log, record, now } = parts;
  let routines: Routine[] = [];
  let routineProblems = "";
  let activeRun: { name: string; startedAt: number; sawTool: boolean } | undefined;
  /** The shelf's id for each routine's run in progress. */
  const runIds = new Map<string, string>();

  const scheduler = createScheduler({
    publish: (tick) => parts.bus.publish(tick),
    book: createScheduleBook({ file: scheduleBookFile(parts.paths), warn: (line) => log(line) }),
  });

  async function refresh(): Promise<void> {
    const loaded = await loadRoutines(parts.paths.routines);
    // With no agent of Varys's own (`agent.default: "none"`), a routine runs only when it names
    // one; the rest would fail every time they fire.
    const agentless =
      parts.config.agent.default === noAgentId
        ? loaded.routines.filter((routine) => routine.agent === undefined)
        : [];
    const problems = [
      ...loaded.problems.map((problem) => `${problem.file}: ${problem.errors.join("; ")}`),
      ...agentless.map(
        (routine) =>
          `${routine.name}: names no agent, and Varys starts none (agent.default is "none" in config.json); give it an \`agent:\` line to run it`,
      ),
    ].join("\n");
    if (problems !== routineProblems) {
      routineProblems = problems;
      for (const line of problems.split("\n").filter(Boolean)) {
        log(`routine skipped, ${line}`);
      }
    }
    const before = routines.map((routine) => routine.name).join(",");
    routines = loaded.routines.filter((routine) => !agentless.includes(routine));
    const after = routines.map((routine) => routine.name).join(",");
    if (before !== after) {
      log(`routines: ${after === "" ? "none" : after.replaceAll(",", ", ")}`);
    }
    scheduler.update(routines);
  }

  /**
   * Where a routine's words go: where the user is, else where its event happened, else the
   * routine's own place.
   */
  function whereFrom(event: VarysEvent, routine: Routine): string | undefined {
    return parts.nearUser(placeOf(event) ?? routine.place);
  }

  function trace(moment: string): void {
    if (activeRun === undefined) {
      return;
    }
    const elapsed = ((now().getTime() - activeRun.startedAt) / 1000).toFixed(1);
    const line = `${activeRun.name} +${elapsed}s ${moment}`;
    if (parts.traceRoutines) log(line);
    else record(line);
  }

  function followProgress(routine: Routine, progress: AgentProgress): void {
    if (activeRun?.name !== routine.name) {
      return;
    }
    if (progress.type === "started") {
      trace("agent started");
      return;
    }
    const input = progress.input === undefined ? "" : `: ${progress.input}`;
    trace(`${activeRun.sawTool ? "tool" : "first tool"} ${progress.name}${input}`);
    activeRun.sawTool = true;
  }

  const runner = createRoutineRunner({
    routines: () => routines,
    agentFor: (name) => parts.agents[name ?? parts.config.agent.default],
    // Spoken replies are recorded by `speak`.
    recent: { ...parts.recent, recordSpoken: () => {} },
    profile: () => readProfile(join(parts.paths.memory, profileFileName)),
    framesDir: parts.paths.frames,
    frames: parts.frames,
    attachFrame: parts.attachFrame,
    onFire: (routine, event) => {
      activeRun = { name: routine.name, startedAt: now().getTime(), sawTool: false };
      const runId = `${routine.name}-${activeRun.startedAt}`;
      runIds.set(routine.name, runId);
      shelf.task(runId, routine.name, "working");
      trace("fired");
      if (routine.greeting !== undefined) {
        void parts
          .speak(routine.greeting, whereFrom(event, routine))
          .then(() => trace("greeting finished playing"));
      }
    },
    onStart: (routine, agent) => log(`running ${routine.name} with ${agentLabel(agent, kinds)}…`),
    situation: () => {
      const room = parts.room?.() ?? "";
      const now = room === "" ? "" : `Right now, from Varys's senses:\n${room}`;
      return [parts.talkingNow() ? alreadyTalking : "", now]
        .filter((each) => each !== "")
        .join("\n\n");
    },
    onProgress: followProgress,
    record,
    explainFailure: (reply, agent) => failureMessage(reply, agent, kinds),
    onRun: (run: RoutineRun) => {
      const runId = runIds.get(run.routine.name);
      if (runId !== undefined) {
        runIds.delete(run.routine.name);
        shelf.task(runId, run.routine.name, run.reply.ok ? "done" : "failed", run.spoken);
      }
      if (run.reply.ok || run.reply.error === undefined) {
        parts.ran(
          run.agent,
          run.reply,
          `${run.routine.name} finished${run.reply.ok ? "" : " with nothing to say"}`,
        );
      } else {
        log(`${run.routine.name} could not run: ${failureMessage(run.reply, run.agent, kinds)}`);
      }
      if (run.reply.error === "auth" || run.reply.ok) {
        parts.onLogin?.(run.agent, run.reply.ok);
      }
      if (run.spoken !== "") {
        parts.conversation.add("varys", run.spoken);
        void parts.speak(run.spoken, whereFrom(run.event, run.routine));
      }
      trace("finished");
      if (activeRun?.name === run.routine.name) {
        activeRun = undefined;
      }
    },
  });

  return { list: () => routines, refresh, trace, runner, scheduler };
}
