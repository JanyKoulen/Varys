import { rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  agentKinds,
  agentLabel,
  defaultAgentId,
  findAgentKind,
  noAgentId,
} from "../agents/kinds.js";
import type { InboxResult, SendToInbox } from "../agents/session-inbox.js";
import { failureMessage } from "../chats/agent-messages.js";
import { type AgentRegistry, agentName, createAgentRegistry } from "../chats/agent-registry.js";
import { approveAnswerMs, askApproval, describeToolUse } from "../chats/approve.js";
import { resumeCommand } from "../chats/resume.js";
import { createStoppedSteps, retryWindowMs } from "../chats/stopped-steps.js";
import { createSwitchboard, type Switchboard } from "../chats/switchboard.js";
import { retryFilePath } from "../control/control-protocol.js";
import type { ControlHandlers } from "../control/control-server.js";
import { type Conductor, createConductor } from "../conversation/conductor.js";
import {
  type ConversationLog,
  createConversationLog,
  speakerName,
} from "../conversation/conversation-log.js";
import type { EventBus, Unsubscribe } from "../core/event-bus.js";
import {
  reservedEventNames,
  timestampNow,
  type UserSaid,
  type VarysEvent,
} from "../core/events.js";
import { nearObjectEvents, objectEventWords } from "../core/objects.js";
import type { VarysPaths } from "../core/paths.js";
import type {
  Agent,
  AgentProgress,
  AgentReply,
  AudioSink,
  AudioSource,
  FrameSource,
  JpegBytes,
  TextToSpeech,
  TokenUsage,
} from "../core/providers.js";
import { loadRoutines } from "../routines/load.js";
import { matchRoutines } from "../routines/match.js";
import { profileFileName, readProfile } from "../routines/profile.js";
import { createRecentEvents, describeEvent, type RecentEvents } from "../routines/recent-events.js";
import type { Routine } from "../routines/routine.js";
import { createRoutineRunner, type FrameAttacher, type RoutineRun } from "../routines/runner.js";
import { createScheduler } from "../routines/schedule.js";
import { createScheduleBook, scheduleBookFile } from "../routines/schedule-book.js";
import {
  createShelf,
  type Shelf,
  shelfFile,
  type TaskSession,
  taskIdPrefix,
} from "../routines/shelf.js";
import { recentFileName } from "../routines/workspace.js";
import { createWatches, defaultWatchMs, type Watch, watchMessage } from "../senses/watches.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Places } from "../server/places.js";
import { takePhoto } from "../vision/photos.js";
import { createSpeech, type Speech } from "../voice/speech.js";
import type { AppConfig } from "./config.js";

/** How a speech is said: `queued` false plays at once; `idleMs` and `leadIn` as in `SpeechOptions`. */
/** Told to a routine that runs while the user is already talking with Varys. */
const alreadyTalking =
  "The user is already talking with Varys right now and has been greeted. Don't greet or " +
  "welcome them again: say only what is new and worth hearing, briefly, or set ok to false " +
  "if nothing is.";

export interface SpeechStart {
  queued?: boolean;
  idleMs?: number;
  leadIn?: boolean;
  /**
   * A short reply that would wait longer than this for its turn, behind something else Varys
   * is saying, is dropped: "On it." heard twenty seconds late no longer fits.
   */
  lateAfterMs?: number;
}

/** Only a reply this short is dropped for coming late; anything longer is still said. */
const lateMaxChars = 60;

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
   * so everything sounds like one voice. Undefined when it can't; resolves once said, or with
   * false if it couldn't say it after all.
   */
  say?(deviceId: string, text: string): Promise<boolean> | undefined;
  /**
   * Asks in an open live conversation and resolves with what the user says next, so the
   * conversation that already hears them well also hears the answer. Undefined when it can't;
   * resolves with undefined if it couldn't ask after all.
   */
  ask?(
    deviceId: string,
    question: string,
    signal: AbortSignal,
  ): Promise<string | undefined> | undefined;
  /**
   * Background for an open conversation on the device: words Varys said word for word outside
   * it, e.g. a session's answer, so a follow-up about them makes sense.
   */
  inform?(deviceId: string, text: string): void;
  /**
   * The user is saying something on the device, Varys works on or says the answer to it, or it
   * asked them something they haven't answered yet: other agents' words wait.
   */
  busy?(deviceId: string): boolean;
  /** Ends any open conversation, so the next one starts fresh. */
  reset?(): void;
  /** The camera saw the user leave the place. */
  left?(deviceId: string): void;
  close(): void;
}

export interface AppParts {
  /** Forgets the agent's conversation so far, for "start fresh". */
  onReset?: () => Promise<void>;
  /** Lets go of today's chat, unless it is answering, so another app can open it. */
  onLetGo?: () => Promise<boolean>;
  paths: VarysPaths;
  config: AppConfig;
  bus: EventBus;
  sensors: Sensors;
  /** The places Varys follows; each has its own microphone, camera and speaker. */
  listDevices: () => Promise<Device[]>;
  /** Picks which device hears, sees and speaks in each place. */
  places?: Pick<Places, "choose" | "list">;
  /** Tells the app to look at the device list again, e.g. after pairing. */
  onDevicesChange?: (listener: () => void) => Unsubscribe;
  /** Told whether an agent's login worked, so a needed login can be remembered across restarts. */
  onLogin?: (agent: string, ok: boolean) => void;
  /** Also shows each log line in the console's timeline. */
  activity?: (text: string, detail: ActivityDetail) => void;
  /** Counts the tokens of each agent run Varys started. */
  usage?: (agent: string, usage: TokenUsage | undefined) => void;
  listeners: DeviceListener[];
  textToSpeech?: TextToSpeech;
  /** Decides who speaks and who listens on each device; shared with the live conversation. */
  conductor?: Conductor;
  /**
   * Whether an agent process is still running, by its id, so a session closed without a word
   * leaves the list of sessions. Without it, a session leaves when it says so or stops checking in.
   */
  processAlive?: (pid: number) => boolean;
  /** Hears the answer to an agent's spoken question, without the wake word. */
  listenForAnswer?: (deviceId: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;
  agents: Record<string, Agent>;
  /** Writes words to an open session's inbox; by default, through the session's agent. */
  sendToSession?: SendToInbox;
  attachFrame?: FrameAttacher;
  /** Which sound an event name is, for `when`, e.g. "Microwave oven" for `microwave_oven`. */
  sounds?: {
    heardAs(name: string): string | undefined;
    soundsNear(name: string): string[];
  };
  log: (line: string) => void;
  /** Show what was heard in the log. Off by default, since transcripts are private. */
  showTranscripts?: boolean;
  /** With --verbose, log fired, agent started, each tool, each say and finished. */
  traceRoutines?: boolean;
  /**
   * The trace file: gets the detail the log leaves out without --verbose, and the full prompt
   * and answer of every agent run. Lines arrive with the time in front, like the log's.
   */
  traceFile?: (text: string) => void;
  devicePollMs?: number;
  routinePollMs?: number;
  now?: () => Date;
}

export interface App {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** `exact` text is said word for word in Varys's voice, never by the live voice. */
  speak(text: string, deviceId?: string, options?: { exact?: boolean }): Promise<void>;
  /**
   * Starts saying text that is still being written, such as an agent's answer: each sentence
   * plays as soon as it is ready, in turn with everything else said on the device.
   */
  startSpeech(deviceId?: string, options?: SpeechStart): Speech;
  /** Stops at once whatever Varys is saying on the device, or everywhere. */
  stopSpeaking(deviceId?: string): void;
  /** What Varys is saying on the device now, as far as it has gone. */
  sayingOn(deviceId: string): string;
  /** When Varys last finished saying something on the device, if the user heard any of it. */
  saidOn(deviceId: string): number | undefined;
  /** Handlers for the localhost control endpoint used by the CLI and MCP server. */
  control: ControlHandlers;
  routines(): readonly Routine[];
  /** When each scheduled routine runs next. */
  nextRuns(): ReadonlyMap<string, Date>;
  /**
   * The event names routines and waits are waiting for now, e.g. `microwave_oven`, so the
   * microphones listen for any of them that is a sound.
   */
  waitingFor(): string[];
  /** Writes a timestamped line to the terminal and the console's timeline. */
  log(line: string, detail?: ActivityDetail): void;
  /** Detail such as what was heard: logged with --verbose, otherwise only in the trace file. */
  trace(line: string, detail?: ActivityDetail): void;
  /** Long text such as an agent's whole prompt, for the trace file only. */
  record(text: string): void;
  /**
   * An agent run Varys started has finished, e.g. a voice request: counts its tokens and adds
   * it to the timeline with the command that reopens its session in `folder`.
   */
  ran(agent: string, reply: AgentReply, line: string, folder?: string): void;
  recent: RecentEvents;
  /** The user's sessions, tasks Varys started and what the user asked, over the last day. */
  shelf: Shelf;
  /**
   * Runs a task Varys started, e.g. a voice request, in `folder`, keeping it on the shelf with
   * the agent session it runs in, so the view can show where it runs and reopen it.
   */
  task(
    title: string,
    /** `note` tells the shelf what the task is doing now, e.g. "using the browser". */
    work: (note: (text: string) => void) => Promise<string>,
    folder?: string,
    session?: () => TaskSession,
    /** Which chat it runs in, e.g. "new chat", for the view. */
    chat?: string,
  ): Promise<string>;
  /** What the user, Varys and sessions said lately, for the terminal view. */
  conversation: ConversationLog;
  nameOf(deviceId: string): string;
  /** Who speaks and who listens on each device, e.g. "asking" until a question is answered. */
  conductor: Conductor;
  /** Passes what the user says to agents, and says what agents say, at the right moment. */
  switchboard: Switchboard;
  /** The user's Claude Code and Codex sessions, from their hooks. */
  agents: AgentRegistry;
  /**
   * Runs the `user_said` routines whose phrases are in what the user said on the device, e.g.
   * "good night". False when none has a phrase that fits.
   */
  fireSpoken(words: string, deviceId?: string): boolean;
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
  const log = (line: string, detail: ActivityDetail = {}) => {
    parts.log(`${clock(now())}  ${line}`);
    parts.activity?.(line, detail);
  };
  const record = (text: string) => parts.traceFile?.(`${clock(now())}  ${text}`);
  const traceLine = (line: string, detail: ActivityDetail = {}) => {
    if (parts.showTranscripts) log(line, detail);
    else record(line);
  };

  /** Counts a run that reached the agent, and logs it with a way to reopen its session. */
  function ran(agent: string, reply: AgentReply, line: string, folder?: string): void {
    if (reply.sessionId !== undefined || reply.usage !== undefined) {
      parts.usage?.(agent, reply.usage);
    }
    const resume =
      reply.sessionId === undefined
        ? undefined
        : resumeCommand(agent, reply.sessionId, folder ?? parts.paths.agent);
    log(line, { kind: "done", ...(resume === undefined ? {} : { resume }) });
  }
  const recent = createRecentEvents({ file: join(parts.paths.memory, recentFileName) });
  const names = new Map<string, string>();
  const watching = new Map<string, Unsubscribe[]>();
  const pendingAsks: PendingAsk[] = [];
  const conductor = parts.conductor ?? createConductor();
  const kinds = agentKinds(parts.config.agent.custom);
  const agents = createAgentRegistry({
    now: () => now().getTime(),
    kinds,
    ...(parts.processAlive === undefined ? {} : { alive: parts.processAlive }),
  });
  const shelf = createShelf({ file: shelfFile(parts.paths), now: () => now().getTime() });
  const conversation = createConversationLog(() => now().getTime());
  /** The shelf's id for each routine's run in progress. */
  const runIds = new Map<string, string>();
  /** Tasks Varys started that are still running, so a permission they ask for marks them. */
  const running = new Map<
    string,
    { title: string; folder: string | undefined; session: () => TaskSession }
  >();
  let tasksStarted = 0;
  const timers: NodeJS.Timeout[] = [];
  const cleanups: Unsubscribe[] = [];
  let routines: Routine[] = [];
  let routineProblems = "";
  let lastDevice: string | undefined;
  let unsubscribeBus: Unsubscribe | undefined;
  let activeRun: { name: string; startedAt: number; sawTool: boolean } | undefined;
  /** What is being said on each device, so it can be stopped. */
  const speeches = new Set<{ target: string | undefined; speech: Speech }>();
  /** When Varys last finished saying something on each speaker, heard by the user. */
  const lastSaid = new Map<string | undefined, number>();
  /** Permission questions still being asked, by session id, until that session moves on. */
  const movedOn = new Set(["Stop", "StopFailure", "UserPromptSubmit", "agent-turn-complete"]);
  const approvals = new Map<string, Set<AbortController>>();
  /** Ends every question still waiting, so stopping isn't held up by one. */
  const stopAsking = new AbortController();
  /** Writes and removes the file that wakes the PreToolUse hook, one change at a time. */
  let retryFile: Promise<void> = Promise.resolve();
  /** Steps auto mode stopped: a yes said to one waits here for Claude's retry. */
  const stoppedSteps = createStoppedSteps({
    now: () => now().getTime(),
    onWaiting: (waiting) => {
      const file = retryFilePath(parts.paths);
      retryFile = retryFile
        .then(() => (waiting ? writeFile(file, "", { mode: 0o600 }) : rm(file, { force: true })))
        .catch((error: unknown) => log(`couldn't update ${file}: ${(error as Error).message}`));
    },
  });

  const nameOf = (deviceId: string) => names.get(deviceId) ?? deviceId;

  /** What Varys keeps an eye or an ear out for while something waits for `event`. */
  function lookoutFor(event: string): string | undefined {
    const sees = objectEventWords(event);
    if (sees !== undefined) return `watching for ${sees}`;
    const hears = parts.sounds?.heardAs(event);
    return hears === undefined ? undefined : `listening for ${hears}`;
  }

  /** For a name Varys can't sense, the closest it can: `cell_phone_appeared` for `phone_appeared`. */
  function namesNear(event: string): string[] {
    if (reservedEventNames.includes(event) || event === "lights_on") return [];
    const sounds = parts.sounds?.soundsNear(event) ?? [];
    const things = nearObjectEvents(event);
    const thingFirst = /_(appeared|appears|arrived|arrives|seen|gone|left|leaves)$/.test(event);
    return (thingFirst ? [...things, ...sounds] : [...sounds, ...things]).slice(0, 3);
  }
  // "Tell me when the doorbell rings": waits that cost nothing until they happen.
  const watches = createWatches({ now: () => now().getTime() });

  /** Writes words to an open session's inbox, through the agent that session runs. */
  function deliverTo(inbox: string, text: string): Promise<InboxResult> {
    if (parts.sendToSession !== undefined) return parts.sendToSession(inbox, text);
    const session = agents.list().find((agent) => agent.socket === inbox);
    // A session listed before Varys kept which agent it runs has the default agent's inbox.
    const deliver = findAgentKind(session?.harness ?? defaultAgentId, kinds)?.deliver;
    return deliver === undefined
      ? Promise.resolve({ sent: false, reason: "failed", error: "its agent can't take messages" })
      : deliver(inbox, text);
  }

  const switchboard = createSwitchboard({
    agents,
    // A session's words are said as it wrote them.
    speak: (text, deviceId) => speak(text, deviceId, { exact: true }),
    busy: (deviceId) => {
      const target = speakerFor(deviceId);
      if (target === undefined) return false;
      // The conversation there comes first: the user's words, the answer to them, and theirs to
      // a question it asked.
      if (parts.listeners.some((listener) => listener.busy?.(target) === true)) return true;
      return !["idle", "talking"].includes(conductor.state(target));
    },
    send: async (socket, text, words) => {
      const sent = await deliverTo(socket, text);
      const to = agents.list().find((agent) => agent.socket === socket);
      if (sent.sent && to !== undefined) {
        conversation.add("varys", words, "sent", speakerName(to.name), to.folder, "open chat");
        // "Go ahead" after a no: the step it tries again is asked about once more.
        if (to.sessionId !== undefined) stoppedSteps.unhush(to.sessionId);
      }
      if (!sent.sent && sent.reason === "gone") {
        const session = agents.list().find((agent) => agent.socket === socket);
        const ended = session === undefined ? undefined : agents.checkOut(session.id);
        if (ended !== undefined) shelf.session(ended);
      }
      return sent;
    },
    log: (line) => log(line),
  });

  function kindOf(event: VarysEvent): ActivityDetail {
    switch (event.type) {
      case "user_said":
        return { kind: "heard" };
      case "person_entered":
      case "person_left":
        return { kind: "seen" };
      case "agent_notification":
        return { kind: "done" };
      case "schedule_tick":
        return {};
      case "custom":
        return event.source === "camera"
          ? { kind: "seen" }
          : event.source === "microphone"
            ? { kind: "heard" }
            : {};
    }
  }

  function describe(event: VarysEvent): string {
    if (event.type === "user_said" && !parts.showTranscripts) {
      record(`heard on ${nameOf(event.deviceId)}: "${event.transcript}"`);
      return `heard a request (${nameOf(event.deviceId)})`;
    }
    const text = describeEvent(event);
    return "deviceId" in event && event.deviceId !== undefined
      ? text.replaceAll(event.deviceId, nameOf(event.deviceId))
      : text;
  }

  const scheduler = createScheduler({
    publish: (tick) => parts.bus.publish(tick),
    book: createScheduleBook({ file: scheduleBookFile(parts.paths), warn: (line) => log(line) }),
  });

  async function refreshRoutines(): Promise<void> {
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

  function speakerFor(deviceId: string | undefined): string | undefined {
    return deviceId ?? lastDevice ?? watching.keys().next().value;
  }

  function cameraFor(deviceId: string | undefined): string {
    const camera = speakerFor(deviceId);
    if (camera === undefined) throw new Error("No camera is connected.");
    return camera;
  }

  /** Where a routine's words go: where its event happened, else the routine's own place. */
  function whereFrom(event: VarysEvent, routine: Routine): string | undefined {
    return ("deviceId" in event ? event.deviceId : undefined) ?? routine.place;
  }

  /** A step of the routine running now, timed from when it fired. */
  function trace(moment: string): void {
    if (activeRun === undefined) {
      return;
    }
    const elapsed = ((now().getTime() - activeRun.startedAt) / 1000).toFixed(1);
    const line = `${activeRun.name} +${elapsed}s ${moment}`;
    if (parts.traceRoutines) log(line);
    else record(line);
  }

  /** Says it in turn on the device, after anything already queued there. */
  function speak(
    text: string,
    deviceId?: string,
    options: { exact?: boolean } = {},
  ): Promise<void> {
    const target = speakerFor(deviceId);
    trace(`said ${JSON.stringify(text)}`);
    // Without a live conversation to say it, synthesis starts now; only playback waits.
    if (!parts.listeners.some((listener) => listener.say !== undefined)) {
      const speech = startSpeech(target);
      speech.end(text);
      return speech.done.then(() => inform(text, target));
    }
    return conductor.turn(target, () => sayNow(text, target, options));
  }

  /** Lets an open conversation know what Varys said outside it. */
  function inform(text: string, target: string | undefined): void {
    if (target === undefined) return;
    for (const listener of parts.listeners) listener.inform?.(target, text);
  }

  /**
   * Says it now, in the open conversation's voice if there is one, otherwise with
   * text-to-speech. `exact` text is read word for word, never rephrased by a live model.
   */
  async function sayNow(
    text: string,
    target: string | undefined,
    options: { exact?: boolean } = {},
  ): Promise<void> {
    const voice = async () => {
      const speech = startSpeech(target, { queued: false });
      speech.end(text);
      await speech.done;
      inform(text, target);
    };
    const live =
      options.exact === true || target === undefined
        ? undefined
        : parts.listeners.reduce<Promise<boolean> | undefined>(
            (sofar, listener) => sofar ?? listener.say?.(target, text),
            undefined,
          );
    if (live === undefined) return voice();
    // The conversation logs the words it actually says.
    recent.recordSpoken(text);
    if (!(await live)) await voice();
  }

  /**
   * Says text as it is written, in Varys's one voice. Synthesis starts with the first
   * sentence, before playback and before the rest of an agent's run, so a greeting isn't stuck
   * behind it; playback waits its turn on the device unless `queued` is false.
   */
  function startSpeech(deviceId?: string, options: SpeechStart = {}): Speech {
    const target = speakerFor(deviceId);
    const voice = target === undefined ? undefined : parts.textToSpeech;
    let late = false;
    const speech = createSpeech({
      now: () => now().getTime(),
      ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
      ...(options.leadIn === undefined ? {} : { leadIn: options.leadIn }),
      synthesize: (text, signal) =>
        voice === undefined
          ? Promise.resolve((async function* () {})())
          : voice.synthesize(text, undefined, signal),
      play: (audio, signal) => {
        const readyAt = now().getTime();
        const play = async () => {
          if (target === undefined || voice === undefined) return;
          const waited = now().getTime() - readyAt;
          if (
            options.lateAfterMs !== undefined &&
            waited > options.lateAfterMs &&
            speech.said().length <= lateMaxChars
          ) {
            late = true;
            speech.stop();
            return;
          }
          try {
            await parts.sensors.speakers.play(target, audio, signal);
          } catch (error) {
            log(`could not speak on ${nameOf(target)}: ${(error as Error).message}`);
          }
        };
        return options.queued === false ? play() : conductor.turn(target, play);
      },
      onError: (error) => log(`could not say a sentence: ${(error as Error).message}`),
    });
    const entry = { target, speech };
    speeches.add(entry);
    void speech.done.then(() => {
      speeches.delete(entry);
      const said = speech.said();
      if (said === "") return;
      const where = target === undefined ? " (no speaker connected)" : "";
      if (late) {
        traceLine(`not said, as it came too late: "${said}"`);
        return;
      }
      // Stopped before a sound of it played: the user never heard it.
      if (speech.stopped && speech.marks().audio === undefined) {
        traceLine(`not said, as it was stopped first: "${said}"`);
        return;
      }
      lastSaid.set(target, now().getTime());
      log(`Varys: "${said}"${where}${speech.stopped ? " (stopped)" : ""}`, { kind: "said" });
      recent.recordSpoken(said);
    });
    return speech;
  }

  function stopSpeaking(deviceId?: string): void {
    const target = deviceId === undefined ? undefined : speakerFor(deviceId);
    for (const entry of [...speeches]) {
      if (deviceId === undefined || entry.target === target) entry.speech.stop();
    }
  }

  function saidOn(deviceId: string): number | undefined {
    return lastSaid.get(speakerFor(deviceId));
  }

  function sayingOn(deviceId: string): string {
    const target = speakerFor(deviceId);
    return [...speeches]
      .filter((entry) => entry.target === target)
      .map((entry) => entry.speech.said())
      .join(" ");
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

  /** The user is in a conversation with Varys on some device right now. */
  const talkingNow = () =>
    [...watching.keys()].some((id) => ["talking", "working"].includes(conductor.state(id)));

  const runner = createRoutineRunner({
    routines: () => routines,
    agentFor: (name) => parts.agents[name ?? parts.config.agent.default],
    // Spoken replies are recorded by `speak`.
    recent: { ...recent, recordSpoken: () => {} },
    profile: () => readProfile(join(parts.paths.memory, profileFileName)),
    framesDir: parts.paths.frames,
    frames: parts.sensors.frames,
    ...(parts.attachFrame === undefined ? {} : { attachFrame: parts.attachFrame }),
    onFire: (routine, event) => {
      activeRun = { name: routine.name, startedAt: now().getTime(), sawTool: false };
      const runId = `${routine.name}-${activeRun.startedAt}`;
      runIds.set(routine.name, runId);
      shelf.task(runId, routine.name, "working");
      trace("fired");
      if (routine.greeting !== undefined) {
        void speak(routine.greeting, whereFrom(event, routine)).then(() =>
          trace("greeting finished playing"),
        );
      }
    },
    onStart: (routine, agent) => log(`running ${routine.name} with ${agentLabel(agent, kinds)}…`),
    situation: () => (talkingNow() ? alreadyTalking : undefined),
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
        ran(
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
        conversation.add("varys", run.spoken);
        void speak(run.spoken, whereFrom(run.event, run.routine));
      }
      trace("finished");
      if (activeRun?.name === run.routine.name) {
        activeRun = undefined;
      }
    },
  });

  function answerAsk(event: UserSaid): boolean {
    // Only an answer heard where the question was asked; anything else is a new request.
    const index = pendingAsks.findIndex((ask) => {
      const where = ask.target ?? ask.deviceId;
      return where === undefined || where === event.deviceId;
    });
    if (index === -1) {
      return false;
    }
    const [ask] = pendingAsks.splice(index, 1);
    ask?.resolve(event.transcript);
    return true;
  }

  async function onEvent(event: VarysEvent): Promise<void> {
    if ("deviceId" in event && event.deviceId !== undefined) {
      lastDevice = event.deviceId;
    }
    if (event.type !== "schedule_tick") {
      log(describe(event), kindOf(event));
    }
    // Agents' news waits while the room is empty and is said when someone comes back.
    if (event.type === "person_entered" || event.type === "person_left") {
      switchboard.presence(event.type === "person_entered");
    }
    if (event.type === "person_left" && event.deviceId !== undefined) {
      for (const listener of parts.listeners) listener.left?.(event.deviceId);
    }
    if (event.type === "user_said" && answerAsk(event)) {
      recent.recordEvent(event);
      return;
    }
    if (event.type === "user_said") shelf.asked(event.transcript);
    for (const watch of watches.fire(event)) {
      keepWatch(watch, event).catch((error: unknown) =>
        log(`couldn't follow up on ${watch.event}: ${(error as Error).message}`),
      );
    }
    // Someone switching on the light will likely walk in soon: start the walk-in's agent now.
    if (event.type === "custom" && event.name === "lights_on") {
      const prepared = runner.prepare("person_entered");
      if (prepared.length > 0) log(`getting ${prepared.join(", ")} ready`);
    }
    await runner.handle(event);
  }

  /** What was waited for happened: say the line, and tell the session that waited. */
  async function keepWatch(watch: Watch, event: VarysEvent): Promise<void> {
    const where = ("deviceId" in event ? event.deviceId : undefined) ?? watch.place;
    const session = watch.agent === undefined ? undefined : agents.get(watch.agent.id);
    log(`${watch.event} happened, which ${watch.by} was waiting for`);
    const telling =
      session?.socket === undefined || session.state === "ended"
        ? undefined
        : deliverTo(session.socket, watchMessage(watch, describe(event), clock(now())));
    // Said now and as asked: it is about this moment, whoever is in the room.
    if (watch.say !== undefined) await speak(watch.say, where);
    if (watch.agent === undefined) return;
    const sent = await telling;
    if (sent?.sent === true) log(`told ${watch.agent.name} that ${watch.event} happened`);
    else log(`couldn't tell ${watch.agent.name} that ${watch.event} happened: it has closed`);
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
    say: (text, deviceId, agent, urgency) => {
      if (agent === undefined) return speak(text, deviceId);
      agents.spoke(agent);
      conversation.add(speakerName(agent.name), text);
      return switchboard.deliver(agent, text, urgency ?? "reply", deviceId);
    },
    look: async (deviceId): Promise<JpegBytes> =>
      parts.sensors.frames.latestFrame(cameraFor(deviceId)),
    photo: async (deviceId) => {
      const photo = await takePhoto({
        frames: parts.sensors.frames,
        camera: cameraFor(deviceId),
        folder: parts.paths.photos,
        log,
      });
      const size = photo.width > 0 ? ` ${photo.width}×${photo.height}` : "";
      log(`saved a${size} photo: ${basename(photo.path)}`);
      const { preview, instead, ...saved } = photo;
      return {
        ...saved,
        preview: Buffer.from(preview).toString("base64"),
        ...(instead === undefined ? {} : { instead }),
      };
    },
    ask: (question, options) => {
      if (options.agent !== undefined) agents.spoke(options.agent);
      const asker = options.from ?? options.agent?.name;
      conversation.add(asker === undefined ? "varys" : speakerName(asker), question, "asked");
      // Listen where the question was spoken, even if another device is used meanwhile.
      const target = speakerFor(options.deviceId);
      // A question is a turn that lasts until it is answered, so one answer can't settle two
      // questions and nothing else is said between a question and its answer.
      return conductor
        .turn(target, () => askNow(question, options, target))
        .then((answer) => {
          conversation.add("you", answer);
          return answer;
        });
    },
    approve: async ({ toolName, toolInput, sessionId, folder, run, stopped }, signal) => {
      const agent = agents.whose({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(folder === undefined ? {} : { folder }),
      });
      // "backend", without the words of its first task.
      const who =
        agent?.name.split(", ")[0] ??
        (run === true || folder === undefined ? "Claude" : agentName("Claude", folder));
      const action = describeToolUse(toolName, toolInput);
      // Auto mode already stopped this step. After a no, or no answer, Claude often tries another
      // way to do the same thing: that isn't asked again until the user talks to the session.
      const step =
        stopped === undefined || sessionId === undefined
          ? undefined
          : { sessionId, toolName, toolInput };
      if (step !== undefined && stoppedSteps.hushed(step.sessionId)) {
        log(`auto mode stopped ${who} from doing this, not asked again: ${action}`);
        return { decision: "unclear", answer: "" };
      }
      // A task Varys started asks too: it shows as needing the user until answered.
      const task =
        run === true
          ? [...running].reverse().find(([, each]) => {
              const where = each.folder ?? parts.paths.agent;
              return folder === undefined || folder === where;
            })
          : undefined;
      if (task !== undefined) {
        const [id, each] = task;
        shelf.task(id, each.title, "approval", `asks to ${action}`, each.folder, each.session());
      }
      const asking = new AbortController();
      const stop = () => asking.abort();
      signal.addEventListener("abort", stop, { once: true });
      const pending = sessionId === undefined ? undefined : (approvals.get(sessionId) ?? new Set());
      if (sessionId !== undefined && pending !== undefined) {
        pending.add(asking);
        approvals.set(sessionId, pending);
      }
      try {
        const result = await askApproval(
          (question) =>
            control.ask(question, {
              timeoutMs: approveAnswerMs,
              // The user must hear exactly what they are allowing.
              exact: true,
              signal: asking.signal,
              ...(agent === undefined ? {} : { agent }),
            }),
          who,
          action,
          asking.signal,
        );
        const outcome = asking.signal.aborted
          ? "answered on screen"
          : result.decision === "allow"
            ? step === undefined
              ? "allowed"
              : "allowed, so it may try again"
            : result.decision === "deny"
              ? "not allowed"
              : run === true || step !== undefined
                ? "no clear answer, so not allowed"
                : "no clear answer, left on screen";
        log(
          step === undefined
            ? `${who} asked to ${action}: ${outcome}`
            : `auto mode stopped ${who} from doing this (${stopped}): ${action}: ${outcome}`,
        );
        if (step !== undefined && !asking.signal.aborted) {
          if (result.decision === "allow") {
            stoppedSteps.allow(step);
            // Gone unused, the yes stops waking the PreToolUse hook.
            const expiry = setTimeout(() => stoppedSteps.waiting(), retryWindowMs + 1000);
            expiry.unref?.();
          } else {
            stoppedSteps.hush(step.sessionId);
          }
        }
        return asking.signal.aborted ? { decision: "unclear", answer: "" } : result;
      } finally {
        signal.removeEventListener("abort", stop);
        if (task !== undefined && running.has(task[0])) {
          const [id, each] = task;
          shelf.task(id, each.title, "working", undefined, each.folder, each.session());
        }
        pending?.delete(asking);
        if (sessionId !== undefined && pending?.size === 0) approvals.delete(sessionId);
      }
    },
    allowed: async (step) => {
      const yes = stoppedSteps.take(step);
      if (yes)
        log(`let through what the user allowed: ${describeToolUse(step.toolName, step.toolInput)}`);
      return yes;
    },
    notify: async (source, message) => {
      parts.bus.publish({ type: "agent_notification", source, message, at: timestampNow() });
    },
    emit: async (request) => {
      parts.bus.publish({ type: "custom", ...request, at: timestampNow() });
    },
    tell: (text, to) => switchboard.tell(text, to),
    when: async (request) => {
      const known = parts.places?.list().map((place) => place.id);
      if (request.place !== undefined && known !== undefined && !known.includes(request.place)) {
        throw new Error(`There is no place called ${request.place}; there is ${known.join(", ")}.`);
      }
      const by = request.agent?.name ?? request.by ?? "a script";
      const lookout = lookoutFor(request.event);
      const near = lookout === undefined ? namesNear(request.event) : [];
      const watch = watches.add({
        event: request.event,
        ...(lookout === undefined ? {} : { lookout }),
        ...(near.length === 0 ? {} : { near }),
        ...(request.place === undefined ? {} : { place: request.place }),
        ...(request.say === undefined ? {} : { say: request.say }),
        ...(request.agent === undefined ? {} : { agent: request.agent }),
        by,
        withinMs: request.withinMs ?? defaultWatchMs,
      });
      const hours = Math.round(((watch.until - now().getTime()) / 3_600_000) * 10) / 10;
      const place = watch.place === undefined ? "" : ` in ${nameOf(watch.place)}`;
      const senses = lookout === undefined ? "" : ` (${lookout})`;
      log(`waiting for ${watch.event}${senses}${place} for ${by}, up to ${hours} h`);
      return watch;
    },
    watches: async () => watches.list(),
    cancelWhen: async (event) => {
      const stopped = watches.stop(event);
      for (const watch of stopped) log(`stopped waiting for ${watch.event} for ${watch.by}`);
      return stopped;
    },
    checkIn: async (checkIn) => {
      const before = agents.get(checkIn.agent.id);
      const known = before !== undefined && before.state !== "ended";
      const { id, name } = agents.checkIn(checkIn);
      if (!known) log(`${name} checked in`);
      const after = agents.get(id);
      // Only news: the heartbeat checks in every half minute.
      if (after !== undefined && (!known || before?.name !== name)) shelf.session(after);
      return name;
    },
    checkOut: async (id, origin) => {
      if (origin.sessionId !== undefined) {
        for (const asking of approvals.get(origin.sessionId) ?? []) asking.abort();
      }
      const ended = agents.checkOut(id, origin);
      if (ended !== undefined) shelf.session(ended);
    },
    status: async (update) => {
      // The session went on (the user answered on screen and it finished or got a new prompt),
      // so a permission question for it is out of date.
      if (update.sessionId !== undefined && movedOn.has(update.event ?? "")) {
        for (const asking of approvals.get(update.sessionId) ?? []) asking.abort();
      }
      // The user typed to the session: a step it gets stopped on next is asked about again.
      if (update.sessionId !== undefined && update.event === "UserPromptSubmit") {
        stoppedSteps.unhush(update.sessionId);
      }
      const agent = agents.update(update);
      if (agent === undefined) return;
      shelf.session(agent);
      if (update.event === "SessionStart") log(`${agent.name} session started`);
      // It has waited a minute for the user since its turn ended: they didn't see it end.
      if (update.event === "Notification" && update.state === "idle") {
        void switchboard
          .unanswered(agent)
          .then((said) => {
            if (said) log(`said ${agent.name}'s outcome: it was waiting for the user`);
          })
          .catch((error: unknown) =>
            log(`couldn't say ${agent.name}'s outcome: ${(error as Error).message}`),
          );
        return;
      }
      if (update.event !== "Stop" && update.event !== "agent-turn-complete") return;
      // Its answer to what the user told it is said; the log still shows it finished.
      // Not awaited: the hook that reported it mustn't wait for the speech.
      void switchboard
        .finished(agent, update.reply)
        .then((said) => {
          if (said) conversation.add(speakerName(agent.name), update.reply ?? "Done.");
        })
        .catch((error: unknown) =>
          log(`couldn't say ${agent.name}'s answer: ${(error as Error).message}`),
        );
      const resume =
        update.harness === undefined || update.sessionId === undefined
          ? undefined
          : resumeCommand(update.harness, update.sessionId, update.folder);
      log(`${agent.name} finished${update.note === undefined ? "" : `: ${update.note}`}`, {
        kind: "done",
        ...(resume === undefined ? {} : { resume }),
      });
    },
    agents: async (withinMs) => (withinMs === undefined ? agents.list() : agents.active(withinMs)),
    rename: async (who, name) => {
      const old = agents.rename(who, name);
      if (old !== undefined) {
        log(`renamed ${old} to ${name}`);
        const renamed = agents.find(name);
        if (renamed !== undefined) shelf.session(renamed);
      }
      return old;
    },
    use: async (role, device, place) => {
      if (parts.places === undefined) throw new Error("Varys has no devices to pick from yet.");
      return parts.places.choose(role, device, place);
    },
    places: async () => parts.places?.list() ?? [],
    letGo: async () => (await parts.onLetGo?.()) ?? true,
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
    if (signal?.aborted === true || stopAsking.signal.aborted) return "";
    const listening = new AbortController();
    let settle: (answer: string) => void = () => {};
    const answer = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const ask: PendingAsk = { deviceId, target, resolve: (text) => finish(text) };
    let leave = (_lingerMs?: number) => {};
    const stop = () => finish("");
    const finish = (text: string) => {
      const index = pendingAsks.indexOf(ask);
      if (index !== -1) {
        pendingAsks.splice(index, 1);
      }
      listening.abort();
      leave();
      stopAsking.signal.removeEventListener("abort", stop);
      settle(text);
    };
    signal?.addEventListener("abort", () => finish(""), { once: true });
    stopAsking.signal.addEventListener("abort", stop, { once: true });
    const spoken = from === undefined ? question : `${from} asks: ${question}`;
    const live =
      target === undefined
        ? undefined
        : parts.listeners.reduce<Promise<string | undefined> | undefined>(
            (sofar, listener) => sofar ?? listener.ask?.(target, spoken, listening.signal),
            undefined,
          );
    if (live !== undefined) {
      const timer = setTimeout(() => finish(""), timeoutMs + answerGraceMs);
      timer.unref?.();
      const text = await Promise.race([live.catch(() => ""), answer]);
      clearTimeout(timer);
      if (text !== undefined) {
        // The conversation marks the device as asking and logs the words it actually says.
        recent.recordSpoken(spoken);
        if (text !== "" && parts.showTranscripts) {
          log(`${nameOf(target ?? "")} answered: "${text}"`, { kind: "heard" });
        }
        finish(text);
        return answer;
      }
      // Already over, e.g. the asker hung up while the conversation was connecting.
      if (listening.signal.aborted) return answer;
      // The conversation couldn't ask after all; ask aloud instead.
    }
    pendingAsks.push(ask);
    // From the question on, what is said there is the answer, not for the conversation.
    if (target !== undefined) leave = conductor.enter(target, "asking", { mic: "answer" });
    await sayNow(spoken, target, { exact: exact === true });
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
            log(`${nameOf(target)} answered: "${text}"`, { kind: "heard" });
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
    startSpeech: (deviceId, options) => startSpeech(deviceId, options),
    stopSpeaking,
    sayingOn,
    saidOn,
    routines: () => routines,
    nextRuns: () => scheduler.upcoming(),
    waitingFor: () => [
      ...new Set([
        ...watches.list().map((watch) => watch.event),
        ...routines.flatMap((routine) =>
          routine.trigger.on === "event" ? [routine.trigger.event] : [],
        ),
      ]),
    ],
    log,
    trace: traceLine,
    record,
    ran,
    recent,
    shelf,
    nameOf,

    async task(title, work, folder, session = () => ({}), chat) {
      tasksStarted += 1;
      const id = `${taskIdPrefix}${now().getTime()}-${tasksStarted}`;
      shelf.task(id, title, "working", undefined, folder, session());
      // "varys ─▶ website", or "general" for Varys's own folder.
      const where =
        folder === undefined || folder === parts.paths.agent ? "general" : basename(folder);
      conversation.add("varys", title, "started", where, folder ?? parts.paths.agent, chat);
      running.set(id, { title, folder, session });
      try {
        const answer = await work((note) =>
          shelf.task(id, title, "working", note, folder, session()),
        );
        shelf.task(id, title, "done", answer, folder, session());
        return answer;
      } catch (error) {
        shelf.task(id, title, "failed", undefined, folder, session());
        throw error;
      } finally {
        running.delete(id);
      }
    },
    conversation,
    conductor,
    switchboard,
    agents,

    fireSpoken(words, deviceId) {
      const where = speakerFor(deviceId);
      if (where === undefined) return false;
      const event: UserSaid = {
        type: "user_said",
        deviceId: where,
        at: timestampNow(),
        transcript: words.slice(0, 2000),
      };
      const phrased = matchRoutines(event, routines).filter(
        ({ trigger }) => trigger.on === "user_said" && trigger.phrases !== undefined,
      );
      if (phrased.length === 0) return false;
      parts.bus.publish(event);
      return true;
    },

    async start() {
      // Sessions from before a restart stay listed until their hooks say more.
      await shelf.load();
      agents.restore(shelf.sessions());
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
      switchboard.stop();
      for (const stops of watching.values()) {
        for (const stop of stops) {
          stop();
        }
      }
      watching.clear();
      for (const listener of parts.listeners) {
        listener.close();
      }
      stopAsking.abort();
      await runner.close();
      await conductor.settled();
      await recent.flush();
      await shelf.flush();
      // A yes dies with Varys; the file would only make every tool call start Node.
      await retryFile;
      await rm(retryFilePath(parts.paths), { force: true }).catch(() => {});
    },
  };
}
