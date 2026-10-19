import { join } from "node:path";
import type { EventBus, Unsubscribe } from "../core/event-bus.js";
import { timestampNow, type UserSaid, type VarysEvent } from "../core/events.js";
import type { VarysPaths } from "../core/paths.js";
import type {
  Agent,
  AgentProgress,
  AudioSink,
  AudioSource,
  FrameSource,
  JpegBytes,
  TextToSpeech,
} from "../core/providers.js";
import { loadRoutines } from "../routines/load.js";
import { createRecentEvents, describeEvent, type RecentEvents } from "../routines/recent-events.js";
import type { Routine } from "../routines/routine.js";
import { createRoutineRunner, type FrameAttacher, type RoutineRun } from "../routines/runner.js";
import { createScheduler } from "../routines/schedule.js";
import { recentFileName } from "../routines/workspace.js";
import { agentLabel, failureMessage } from "./agent-messages.js";
import { createAgentRegistry } from "./agent-registry.js";
import type { AppConfig } from "./config.js";
import type { ControlHandlers } from "./control-server.js";

export interface Device {
  id: string;
  name: string;
}

export interface Sensors {
  frames: FrameSource;
  speakers: AudioSink;
  microphones: AudioSource;
}

/** Something that follows a device while it is connected, such as presence or the wake word. */
export interface DeviceListener {
  label: string;
  watch(deviceId: string): Unsubscribe;
  /**
   * Speaks through this listener instead of text-to-speech, e.g. in an open live conversation,
   * so everything sounds like one voice. Undefined when it can't; resolves once said.
   */
  say?(deviceId: string, text: string): Promise<void> | undefined;
  /**
   * Asks in an open live conversation and resolves with what the user says next, so the
   * conversation that already hears them well also hears the answer. Undefined when it can't.
   */
  ask?(deviceId: string, question: string, signal: AbortSignal): Promise<string> | undefined;
  /** Ends any open conversation, so the next one starts fresh. */
  reset?(): void;
  close(): void;
}

export interface AppParts {
  /** Forgets the agent's conversation so far, for "start fresh". */
  onReset?: () => Promise<void>;
  paths: VarysPaths;
  config: AppConfig;
  bus: EventBus;
  sensors: Sensors;
  listDevices: () => Promise<Device[]>;
  /** Tells the app to look at the device list again, e.g. after pairing. */
  onDevicesChange?: (listener: () => void) => Unsubscribe;
  /** Told whether an agent's login worked, so a needed login can be remembered across restarts. */
  onLogin?: (agent: string, ok: boolean) => void;
  /** Also shows each log line in the console's activity list. */
  activity?: (text: string) => void;
  listeners: DeviceListener[];
  textToSpeech?: TextToSpeech;
  /** Hears the answer to an agent's spoken question, without the wake word. */
  listenForAnswer?: (deviceId: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;
  agents: Record<string, Agent>;
  attachFrame?: FrameAttacher;
  log: (line: string) => void;
  /** Show what was heard in the log. Off by default, since transcripts are private. */
  showTranscripts?: boolean;
  /** With --verbose, log fired, agent started, first tool, each say and finished. */
  traceRoutines?: boolean;
  devicePollMs?: number;
  routinePollMs?: number;
  now?: () => Date;
}

export interface App {
  start(): Promise<void>;
  stop(): Promise<void>;
  speak(text: string, deviceId?: string): Promise<void>;
  /** Handlers for the localhost control endpoint used by the CLI and MCP server. */
  control: ControlHandlers;
  routines(): readonly Routine[];
  /** Writes a timestamped line to the terminal and the console's activity list. */
  log(line: string): void;
  recent: RecentEvents;
  nameOf(deviceId: string): string;
  /** True from the moment a question is asked on the device until it is answered. */
  isAsking(deviceId: string): boolean;
}

interface PendingAsk {
  deviceId: string | undefined;
  /** Where the question is spoken and the answer heard. */
  target?: string | undefined;
  resolve: (answer: string) => void;
}

/** Time to transcribe an answer that was still being spoken when the window closed. */
const answerGraceMs = 10_000;

function clock(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

/**
 * Connects the pieces: events from cameras and microphones go to routines, routines run the
 * agent, and replies are spoken on the device the event came from.
 */
export function createApp(parts: AppParts): App {
  const now = parts.now ?? (() => new Date());
  const log = (line: string) => {
    parts.log(`${clock(now())}  ${line}`);
    parts.activity?.(line);
  };
  const recent = createRecentEvents({ file: join(parts.paths.memory, recentFileName) });
  const names = new Map<string, string>();
  const watching = new Map<string, Unsubscribe[]>();
  const pendingAsks: PendingAsk[] = [];
  const askTurns = new Map<string | undefined, Promise<void>>();
  const agents = createAgentRegistry();
  const timers: NodeJS.Timeout[] = [];
  const cleanups: Unsubscribe[] = [];
  let routines: Routine[] = [];
  let routineProblems = "";
  let lastDevice: string | undefined;
  let speech: Promise<void> = Promise.resolve();
  let unsubscribeBus: Unsubscribe | undefined;
  let activeRun: { name: string; startedAt: number; sawTool: boolean } | undefined;

  const nameOf = (deviceId: string) => names.get(deviceId) ?? deviceId;

  function describe(event: VarysEvent): string {
    if (event.type === "user_said" && !parts.showTranscripts) {
      return `heard a request (${nameOf(event.deviceId)})`;
    }
    const text = describeEvent(event);
    return "deviceId" in event ? text.replaceAll(event.deviceId, nameOf(event.deviceId)) : text;
  }

  const scheduler = createScheduler({ publish: (tick) => parts.bus.publish(tick) });

  async function refreshRoutines(): Promise<void> {
    const loaded = await loadRoutines(parts.paths.routines);
    const problems = loaded.problems
      .map((problem) => `${problem.file}: ${problem.errors.join("; ")}`)
      .join("\n");
    if (problems !== routineProblems) {
      routineProblems = problems;
      for (const line of problems.split("\n").filter(Boolean)) {
        log(`routine skipped, ${line}`);
      }
    }
    const before = routines.map((routine) => routine.name).join(",");
    routines = loaded.routines;
    const after = routines.map((routine) => routine.name).join(",");
    if (before !== after) {
      log(`routines: ${after === "" ? "none" : after.replaceAll(",", ", ")}`);
    }
    scheduler.update(routines);
  }

  function speakerFor(deviceId: string | undefined): string | undefined {
    return deviceId ?? parts.config.devices.speaker ?? lastDevice ?? watching.keys().next().value;
  }

  function trace(moment: string): void {
    if (!parts.traceRoutines || activeRun === undefined) {
      return;
    }
    const elapsed = ((now().getTime() - activeRun.startedAt) / 1000).toFixed(1);
    log(`${activeRun.name} +${elapsed}s ${moment}`);
  }

  /** `exact` text is read word for word by text-to-speech, never rephrased by a live model. */
  function speak(text: string, deviceId?: string, exact = false): Promise<void> {
    const target = speakerFor(deviceId);
    trace(`said ${JSON.stringify(text)}`);
    const liveTarget = exact ? undefined : target;
    const canSayLive =
      liveTarget !== undefined && parts.listeners.some((listener) => listener.say !== undefined);
    if (canSayLive) {
      // In turn after anything already queued; falls back to text-to-speech if nothing can.
      const said = speech.then(() => {
        const live = parts.listeners.reduce<Promise<void> | undefined>(
          (sofar, listener) => sofar ?? listener.say?.(liveTarget, text),
          undefined,
        );
        if (live === undefined) return speakWithVoice(text, target)();
        log(`Varys: "${text}"`);
        recent.recordSpoken(text);
        return live;
      });
      speech = said;
      return said;
    }
    speech = speech.then(speakWithVoice(text, target));
    return speech;
  }

  /** Starts synthesis at once and returns the playback step. */
  function speakWithVoice(text: string, target: string | undefined): () => Promise<void> {
    // Start synthesis now, before playback and before the agent, so a greeting isn't stuck
    // behind the rest of the run. Playback stays one sentence at a time.
    const synthesis =
      target === undefined || parts.textToSpeech === undefined
        ? undefined
        : parts.textToSpeech.synthesize(text);
    if (synthesis !== undefined) {
      void synthesis.catch(() => {});
    }
    const say = async () => {
      log(`Varys: "${text}"${target === undefined ? " (no speaker connected)" : ""}`);
      recent.recordSpoken(text);
      if (target === undefined || synthesis === undefined) {
        return;
      }
      try {
        await parts.sensors.speakers.play(target, await synthesis);
      } catch (error) {
        log(`could not speak on ${nameOf(target)}: ${(error as Error).message}`);
      }
    };
    return say;
  }

  function followProgress(routine: Routine, progress: AgentProgress): void {
    if (!parts.traceRoutines || activeRun?.name !== routine.name) {
      return;
    }
    if (progress.type === "started") {
      trace("agent started");
      return;
    }
    if (!activeRun.sawTool) {
      activeRun.sawTool = true;
      trace(`first tool ${progress.name}`);
    }
  }

  const runner = createRoutineRunner({
    routines: () => routines,
    agentFor: (name) => parts.agents[name ?? parts.config.agent.default],
    // Spoken replies are recorded by `speak`.
    recent: { ...recent, recordSpoken: () => {} },
    framesDir: parts.paths.frames,
    frames: parts.sensors.frames,
    ...(parts.attachFrame === undefined ? {} : { attachFrame: parts.attachFrame }),
    onFire: (routine, event) => {
      if (parts.traceRoutines) {
        activeRun = { name: routine.name, startedAt: now().getTime(), sawTool: false };
        trace("fired");
      }
      if (routine.greeting !== undefined) {
        void speak(routine.greeting, "deviceId" in event ? event.deviceId : undefined);
      }
    },
    onStart: (routine, agent) => log(`running ${routine.name} with ${agentLabel(agent)}…`),
    ...(parts.traceRoutines ? { onProgress: followProgress } : {}),
    onRun: (run: RoutineRun) => {
      if (run.reply.ok || run.reply.error === undefined) {
        log(`${run.routine.name} finished${run.reply.ok ? "" : " with nothing to say"}`);
      } else {
        log(`${run.routine.name} could not run: ${failureMessage(run.reply, run.agent)}`);
      }
      if (run.reply.error === "auth" || run.reply.ok) {
        parts.onLogin?.(run.agent, run.reply.ok);
      }
      if (run.spoken !== "") {
        void speak(run.spoken, "deviceId" in run.event ? run.event.deviceId : undefined);
      }
      trace("finished");
      if (activeRun?.name === run.routine.name) {
        activeRun = undefined;
      }
    },
  });

  function answerAsk(event: UserSaid): boolean {
    const index = pendingAsks.findIndex(
      (ask) => ask.deviceId === undefined || ask.deviceId === event.deviceId,
    );
    if (index === -1) {
      return false;
    }
    const [ask] = pendingAsks.splice(index, 1);
    ask?.resolve(event.transcript);
    return true;
  }

  async function onEvent(event: VarysEvent): Promise<void> {
    if ("deviceId" in event) {
      lastDevice = event.deviceId;
    }
    if (event.type !== "schedule_tick") {
      log(describe(event));
    }
    if (event.type === "user_said" && answerAsk(event)) {
      recent.recordEvent(event);
      return;
    }
    await runner.handle(event);
  }

  async function refreshDevices(): Promise<void> {
    const devices = await parts.listDevices();
    const current = new Set(devices.map((device) => device.id));
    for (const device of devices) {
      names.set(device.id, device.name);
      if (!watching.has(device.id)) {
        watching.set(
          device.id,
          parts.listeners.map((listener) => listener.watch(device.id)),
        );
        log(`watching ${device.name}`);
      }
    }
    for (const [deviceId, stops] of watching) {
      if (!current.has(deviceId)) {
        for (const stop of stops) {
          stop();
        }
        watching.delete(deviceId);
        log(`stopped watching ${nameOf(deviceId)}`);
      }
    }
  }

  function every(ms: number, task: () => Promise<void>, label: string): void {
    const timer = setInterval(() => {
      task().catch((error: unknown) => log(`${label} failed: ${(error as Error).message}`));
    }, ms);
    timer.unref?.();
    timers.push(timer);
  }

  const control: ControlHandlers = {
    say: (text, deviceId, agent) => {
      if (agent !== undefined) agents.spoke(agent);
      return speak(text, deviceId);
    },
    look: async (deviceId): Promise<JpegBytes> => {
      const camera =
        deviceId ?? parts.config.devices.camera ?? lastDevice ?? watching.keys().next().value;
      if (camera === undefined) {
        throw new Error("No camera is connected.");
      }
      return parts.sensors.frames.latestFrame(camera);
    },
    ask: (question, options) => {
      if (options.agent !== undefined) agents.spoke(options.agent);
      // Listen where the question was spoken, even if another device is used meanwhile.
      const target = speakerFor(options.deviceId);
      // One question at a time per speaker, so one answer can't settle two questions.
      const prior = askTurns.get(target);
      const turn =
        prior === undefined
          ? askNow(question, options, target)
          : prior.then(() => askNow(question, options, target));
      const settled = turn.then(
        () => {},
        () => {},
      );
      askTurns.set(target, settled);
      void settled.then(() => {
        if (askTurns.get(target) === settled) askTurns.delete(target);
      });
      return turn;
    },
    notify: async (source, message) => {
      parts.bus.publish({ type: "agent_notification", source, message, at: timestampNow() });
    },
    inbox: (agent, waitMs, signal) => agents.poll(agent, waitMs, signal),
    tell: async (text, to) => {
      const agent = agents.tell(text, to);
      log(
        agent === undefined
          ? `no agent session to pass a message to: "${text}"`
          : `passed a message to ${agent.name}: "${text}"`,
      );
      return agent?.name;
    },
    reset: async () => {
      for (const listener of parts.listeners) listener.reset?.();
      await parts.onReset?.();
      log("started fresh: the next request begins a new conversation");
    },
  };

  async function askNow(
    question: string,
    { deviceId, from, exact, timeoutMs, signal }: Parameters<ControlHandlers["ask"]>[1],
    target: string | undefined,
  ): Promise<string> {
    if (signal?.aborted === true) return "";
    const listening = new AbortController();
    let settle: (answer: string) => void = () => {};
    const answer = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const ask: PendingAsk = { deviceId, target, resolve: (text) => finish(text) };
    const finish = (text: string) => {
      const index = pendingAsks.indexOf(ask);
      if (index !== -1) {
        pendingAsks.splice(index, 1);
      }
      listening.abort();
      settle(text);
    };
    signal?.addEventListener("abort", () => finish(""), { once: true });
    const spoken = from === undefined ? question : `${from} asks: ${question}`;
    const live =
      target === undefined
        ? undefined
        : parts.listeners.reduce<Promise<string> | undefined>(
            (sofar, listener) => sofar ?? listener.ask?.(target, spoken, listening.signal),
            undefined,
          );
    if (live !== undefined) {
      // The conversation logs the words it actually says.
      recent.recordSpoken(spoken);
      const timer = setTimeout(() => finish(""), timeoutMs + answerGraceMs);
      timer.unref?.();
      live.then(
        (text) => {
          if (text !== "" && parts.showTranscripts) {
            log(`${nameOf(target ?? "")} answered: "${text}"`);
          }
          finish(text);
        },
        () => finish(""),
      );
      const result = await answer;
      clearTimeout(timer);
      return result;
    }
    pendingAsks.push(ask);
    await speak(spoken, target, exact);
    // The answer window starts once the question has been heard.
    const hearing = parts.listenForAnswer !== undefined && target !== undefined;
    const timer = setTimeout(() => finish(""), timeoutMs + (hearing ? answerGraceMs : 0));
    timer.unref?.();
    // The next thing said on that device is the answer, so it goes back to the agent that
    // asked, even during a live conversation, where no wake word starts a command.
    if (parts.listenForAnswer !== undefined && target !== undefined) {
      parts.listenForAnswer(target, timeoutMs, listening.signal).then(
        (text) => {
          if (text !== "" && parts.showTranscripts) {
            log(`${nameOf(target)} answered: "${text}"`);
          }
          finish(text);
        },
        (error: unknown) => {
          log(`could not hear the answer: ${(error as Error).message}`);
          finish("");
        },
      );
    }
    const result = await answer;
    clearTimeout(timer);
    return result;
  }

  return {
    control,
    speak,
    routines: () => routines,
    log,
    recent,
    nameOf,
    isAsking: (deviceId) => pendingAsks.some((ask) => ask.target === deviceId),

    async start() {
      await refreshRoutines();
      await refreshDevices();
      unsubscribeBus = parts.bus.subscribeAll((event) => onEvent(event));
      const stopDeviceChanges = parts.onDevicesChange?.(() => {
        refreshDevices().catch((error: unknown) =>
          log(`listing devices failed: ${(error as Error).message}`),
        );
      });
      if (stopDeviceChanges !== undefined) {
        cleanups.push(stopDeviceChanges);
      }
      every(parts.routinePollMs ?? 5000, refreshRoutines, "loading routines");
      every(parts.devicePollMs ?? 3000, refreshDevices, "listing devices");
    },

    async stop() {
      for (const timer of timers) {
        clearInterval(timer);
      }
      unsubscribeBus?.();
      for (const cleanup of cleanups.splice(0)) {
        cleanup();
      }
      scheduler.stop();
      for (const stops of watching.values()) {
        for (const stop of stops) {
          stop();
        }
      }
      watching.clear();
      for (const listener of parts.listeners) {
        listener.close();
      }
      await speech;
      await recent.flush();
    },
  };
}
