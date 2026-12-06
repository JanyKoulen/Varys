import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import {
  agentKinds,
  agentLabel,
  defaultAgentId,
  findSessionAgent,
  noAgentId,
} from "../agents/kinds.js";
import type { InboxResult, SendToInbox } from "../agents/session-inbox.js";
import { failureMessage } from "../chats/agent-messages.js";
import {
  type AgentRegistry,
  type AgentStatus,
  createAgentRegistry,
} from "../chats/agent-registry.js";
import { approveAnswerMs } from "../chats/approve.js";
import type { AgentCensus } from "../chats/census.js";
import type { JudgedLine, Moment } from "../chats/moment-judge.js";
import { onScreen, type ScreenSignals } from "../chats/on-screen.js";
import { resumeCommand } from "../chats/resume.js";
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
import { placeOf, timestampNow, type UserSaid, type VarysEvent } from "../core/events.js";
import type { VarysPaths } from "../core/paths.js";
import type {
  Agent,
  AgentProgress,
  AgentReply,
  AudioSink,
  AudioSource,
  DeviceListener,
  FrameSource,
  JpegBytes,
  TextToSpeech,
  TokenUsage,
} from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { profileFileName, readProfile } from "../memory/profile.js";
import { createRecentEvents, describeEvent, type RecentEvents } from "../memory/recent-events.js";
import {
  createShelf,
  type Shelf,
  shelfFile,
  type TaskSession,
  taskIdPrefix,
} from "../memory/shelf.js";
import { recentFileName } from "../memory/workspace.js";
import { loadRoutines } from "../routines/load.js";
import { matchRoutines } from "../routines/match.js";
import type { Routine } from "../routines/routine.js";
import { createRoutineRunner, type FrameAttacher, type RoutineRun } from "../routines/runner.js";
import { createScheduler } from "../routines/schedule.js";
import { createScheduleBook, scheduleBookFile } from "../routines/schedule-book.js";
import { sightSampleMs } from "../senses/sightings.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Places } from "../server/places.js";
import type { NearbyDevice } from "../server/start.js";
import { staleMs } from "../server/whereabouts.js";
import { type AppConfig, lastGoodConfigPath } from "../setup/config.js";
import { takePhoto, takeStill } from "../vision/photos.js";
import type { Speech, SpeechStart } from "../voice/speech.js";
import { createApprovals, type RunningTask } from "./approvals.js";
import { createAsking } from "./asking.js";
import { createConfigNotice } from "./config-notice.js";
import { createMissingDevices } from "./missing-devices.js";
import { createNewDevices, KNOWN_DEVICES_FILE } from "./new-devices.js";
import { createSessionHooks } from "./session-hooks.js";
import { createSpeaking } from "./speaking.js";
import { createWaits } from "./waits.js";

// The running Varys: the one object every part of `varys start` reaches the others through. It
// loads the routines and sends every event to them and to the recent-events log; everything Varys
// says goes through speaking.ts; agents' requests from the control endpoint (say, ask, approve,
// when, look, tell) are answered here with the help of asking.ts, approvals.ts, waits.ts and
// session-hooks.ts. start.ts builds it; nothing below this folder knows it exists.

/** Told to a routine that runs while the user is already talking with Varys. */
const alreadyTalking =
  "The user is already talking with Varys right now and has been greeted. Don't greet or " +
  "welcome them again: say only what is new and worth hearing, briefly, or set ok to false " +
  "if nothing is.";

/** A pause after a conversation ends, so what Varys says next isn't said over its last words. */
const AFTER_CONVERSATION_MS = 1500;

export interface Device {
  id: string;
  name: string;
}

export interface Sensors {
  frames: FrameSource;
  speakers: AudioSink;
  microphones: AudioSource;
}

/** What a chat's `ask` gets when nobody is here to answer. */
const keptQuestion =
  "(Nobody is here to answer. Varys keeps your question, asks it when the user comes back, and passes their answer to this chat as a new message. End your turn now, saying in your reply what you're waiting for.)";
/** What a chat's `ask` gets when nobody answered in time. */
const answerLater =
  "(no answer yet. If the user answers in the next minute or so, Varys passes it to this chat as a new message. End your turn now, saying in your reply what you're waiting for.)";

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
  places?: Pick<Places, "choose" | "list" | "placeOf"> & Partial<Pick<Places, "whereabouts">>;
  /** Devices found on the network that the user hasn't added yet, such as cameras. */
  nearby?: () => NearbyDevice[];
  /**
   * Hands a request to Varys's own agent and says its answer on the device, e.g. to set up a
   * camera the user said yes to, asking them for its password.
   */
  setUpDevice?: (request: string, deviceId: string) => Promise<void>;
  /**
   * Hands a request to Varys's own agent and says its answer on the device; resolves false
   * when Varys has no agent of its own. How a mistake in config.json is fixed.
   */
  handToAgent?: (request: string, deviceId: string) => Promise<boolean>;
  /** What is wrong with config.json, when Varys started on the last copy that worked. */
  configMistake?: string;
  /** What is wrong with the voice the user picked, e.g. a key OpenAI turned down. */
  voiceProblem?: string;
  /**
   * What Varys can tell about the screen as a chat's turn ends: whether its app is in front,
   * whether the user faces the computer's camera, how long the keyboard has been still. Its
   * answer is said when the user doesn't see it there.
   */
  screenSignals?: (agent: AgentStatus) => Promise<ScreenSignals>;
  /**
   * When the user hears a line a chat says unasked: Varys General judges it from the profile and
   * the moment. Without it, lines are said as the chat marked them.
   */
  judgeMoment?: (line: JudgedLine) => Promise<Moment | undefined>;
  /**
   * Whether a place's camera shows something described in words now, for a wait to see it
   * ("tell me when the package is at the door"). Without it, such waits are turned down.
   */
  judgeSight?: (see: string, place: string) => Promise<boolean>;
  /**
   * The live picture of every place, as the `now` tool gives it, for each routine run: which
   * devices are on and in use, who is in view and what is heard.
   */
  room?: () => string;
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
  /**
   * Each agent's own list of its open sessions, e.g. `claude agents --json`, read now and then so
   * Varys knows sessions whose hooks haven't reported. Without it, only hooks tell.
   */
  openSessions?: (signal: AbortSignal) => Promise<readonly AgentCensus[]>;
  /** How often the agents' lists of open sessions are read. */
  sessionPollMs?: number;
  /** Hears the answer to an agent's spoken question, without the wake word. */
  listenForAnswer?: (deviceId: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;
  agents: Record<string, Agent>;
  /** Writes words to an open session's inbox; by default, through the session's agent. */
  sendToSession?: SendToInbox;
  attachFrame?: FrameAttacher;
  /** The names of the people the user named, for `when` on one arriving, e.g. `anna_arrived`. */
  people?: () => readonly string[];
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
  /** The pause after a conversation before Varys says more there; tests take none. */
  afterConversationMs?: number;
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
  /**
   * A conversation on the device ended: Varys may say there that a picked device can't be
   * reached, or offer a device new to the home.
   */
  afterConversation(deviceId: string): void;
  /** What is wrong with config.json now, said after a conversation; undefined once it is right. */
  configProblem(mistake: string | undefined): void;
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
    log(line, { kind: "done", resume });
  }
  const recent = createRecentEvents({ file: join(parts.paths.memory, recentFileName) });
  const names = new Map<string, string>();
  const watching = new Map<string, Unsubscribe[]>();
  const conductor = parts.conductor ?? createConductor();
  const kinds = agentKinds(parts.config.agent.custom);
  const agents = createAgentRegistry({
    now: () => now().getTime(),
    kinds,
    alive: parts.processAlive,
  });
  const shelf = createShelf({ file: shelfFile(parts.paths), now: () => now().getTime() });
  const conversation = createConversationLog(() => now().getTime());
  /** The shelf's id for each routine's run in progress. */
  const runIds = new Map<string, string>();
  /** Tasks Varys started that are still running, so a permission they ask for marks them. */
  const running = new Map<string, RunningTask>();
  let tasksStarted = 0;
  const timers: NodeJS.Timeout[] = [];
  const cleanups: Unsubscribe[] = [];
  /** Stops reading the agents' lists of open sessions when Varys stops. */
  const reading = new AbortController();
  let routines: Routine[] = [];
  let routineProblems = "";
  /** The place the user last spoke in, and when. */
  let spokeIn: { place: string; at: number } | undefined;
  let unsubscribeBus: Unsubscribe | undefined;
  let activeRun: { name: string; startedAt: number; sawTool: boolean } | undefined;
  /** Ends every question still waiting, so stopping isn't held up by one. */

  const nameOf = (deviceId: string) => names.get(deviceId) ?? deviceId;

  /** Writes words to an open session's inbox, through the agent that session runs. */
  function deliverTo(inbox: string, text: string): Promise<InboxResult> {
    if (parts.sendToSession !== undefined) return parts.sendToSession(inbox, text);
    const session = agents.list().find((agent) => agent.socket === inbox);
    // A session listed before Varys kept which agent it runs has the default agent's inbox.
    const deliver = findSessionAgent(session?.harness ?? defaultAgentId, kinds)?.deliver;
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
    sees: async (agent) =>
      parts.screenSignals === undefined ? undefined : onScreen(await parts.screenSignals(agent)),
    // A message playing by itself isn't a conversation.
    talking: (deviceId) => {
      const target = speakerFor(deviceId);
      return (
        target !== undefined && ["talking", "working", "asking"].includes(conductor.state(target))
      );
    },
    send: async (socket, text, words) => {
      const sent = await deliverTo(socket, text);
      const to = agents.list().find((agent) => agent.socket === socket);
      if (sent.sent && to !== undefined) {
        conversation.add("varys", words, "sent", speakerName(to.name), to.folder, "open chat");
        // "Go ahead" after a no: the step it tries again is asked about once more.
        if (to.sessionId !== undefined) approvals.heardFrom(to.sessionId);
      }
      if (!sent.sent && sent.reason === "gone") {
        const session = agents.list().find((agent) => agent.socket === socket);
        const ended = session === undefined ? undefined : agents.checkOut(session.id);
        if (ended !== undefined) shelf.session(ended);
      }
      return sent;
    },
    judge: parts.judgeMoment,
    // Created below; only asked once someone comes back, long after the start.
    ask: (agent, question) =>
      asking.ask(question, {
        agent: { id: agent.id, name: agent.name },
        from: agent.name,
        timeoutMs: 60_000,
      }),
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

  /**
   * The place the user is in, as far as Varys can tell now: where the signs of them are (the
   * computer they use, the microphone that heard them best), else where they last spoke, if that
   * was a few minutes ago at most. With `long`, where they last spoke however long ago.
   */
  function userPlace(long = false): string | undefined {
    const here = parts.places?.whereabouts?.();
    const place = here === undefined ? undefined : parts.places?.placeOf(here.deviceId);
    if (place !== undefined) return place;
    if (spokeIn === undefined) return undefined;
    return long || now().getTime() - spokeIn.at < staleMs ? spokeIn.place : undefined;
  }

  /** The place a device or place id names, else where the user is, else the first place. */
  function speakerFor(deviceId: string | undefined): string | undefined {
    return deviceId ?? userPlace(true) ?? watching.keys().next().value;
  }

  /** Where to say something about what happened in `place`: where the user is, if Varys knows. */
  function nearUser(place: string | undefined): string | undefined {
    return userPlace() ?? place;
  }

  /**
   * The camera's picture from when the user last spoke in each place, for "what's this?": by the
   * time the agent looks, they may have put down what they showed. In memory only, for a minute.
   */
  const spokeFrames = new Map<string, { at: number; jpeg: JpegBytes }>();
  const spokeFrameMs = 60_000;

  function keepSpokeFrame(deviceId: string | undefined): void {
    const camera = speakerFor(deviceId);
    if (camera === undefined) return;
    parts.sensors.frames.latestFrame(camera).then(
      (jpeg) => spokeFrames.set(camera, { at: now().getTime(), jpeg }),
      // No camera there, or none sending: nothing from this time.
      () => spokeFrames.delete(camera),
    );
  }

  function cameraFor(deviceId: string | undefined): string {
    const camera = speakerFor(deviceId);
    if (camera === undefined) {
      throw new Error("No camera is on. `varys camera on` turns on the computer's own camera.");
    }
    return camera;
  }

  /**
   * Where a routine's words go: where the user is, else where its event happened, else the
   * routine's own place.
   */
  function whereFrom(event: VarysEvent, routine: Routine): string | undefined {
    return nearUser(placeOf(event) ?? routine.place);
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

  const { speak, sayNow, startSpeech, stopSpeaking, saidOn, sayingOn } = createSpeaking({
    listeners: parts.listeners,
    conductor,
    textToSpeech: parts.textToSpeech,
    speakers: parts.sensors.speakers,
    recent,
    speakerFor,
    nameOf,
    trace,
    log,
    traceLine,
    now: () => now().getTime(),
  });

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
    attachFrame: parts.attachFrame,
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
    situation: () => {
      const room = parts.room?.() ?? "";
      const now = room === "" ? "" : `Right now, from Varys's senses:\n${room}`;
      return [talkingNow() ? alreadyTalking : "", now].filter((each) => each !== "").join("\n\n");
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

  async function onEvent(event: VarysEvent): Promise<void> {
    // Only the user's own words say where they are: a camera or a doorbell says where something
    // happened.
    if (event.type === "user_said") spokeIn = { place: event.deviceId, at: now().getTime() };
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
    if (event.type === "user_said") keepSpokeFrame(event.deviceId);
    if (event.type === "user_said" && asking.answer(event)) {
      recent.recordEvent(event);
      return;
    }
    if (event.type === "user_said") shelf.asked(event.transcript);
    waits.happened(event);
    // Someone switching on the light will likely walk in soon: start the walk-in's agent now.
    if (event.type === "custom" && event.name === "lights_on") {
      const prepared = runner.prepare("person_entered");
      if (prepared.length > 0) log(`getting ${prepared.join(", ")} ready`);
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
      task().catch((error: unknown) => log(`${label} failed: ${errorMessage(error)}`));
    }, ms);
    timer.unref?.();
    timers.push(timer);
  }

  // "Tell me when the doorbell rings": waits that cost nothing until they happen.
  const waits = createWaits({
    sounds: parts.sounds,
    people: parts.people,
    places: parts.places,
    agents,
    deliverTo,
    // What was waited for is said where the user is, wherever it happened.
    speak: (text, deviceId) => speak(text, nearUser(deviceId)),
    act: async (routine, event, about, sendOk) => {
      if (sendOk === undefined) return runner.runOnce(routine, event, about);
      // The run's one send goes through unasked, by its id, until the run ends.
      const runId = randomUUID();
      const takeBack = approvals.allowOneSend(runId, sendOk);
      try {
        return await runner.runOnce(routine, event, about, runId);
      } finally {
        takeBack();
      }
    },
    // A yes here lets a message go out later unasked: only the user's own voice counts, and they
    // hear the question word for word.
    ask: (question, signal) =>
      asking.ask(question, {
        timeoutMs: approveAnswerMs,
        exact: true,
        yours: true,
        ...(signal === undefined ? {} : { signal }),
      }),
    describe,
    nameOf,
    clock: () => clock(now()),
    log,
    trace: traceLine,
    now: () => now().getTime(),
    file: join(parts.paths.home, "waits.json"),
    ...(parts.judgeSight === undefined
      ? {}
      : {
          sight: {
            frames: parts.sensors.frames,
            judge: parts.judgeSight,
            publish: (event: VarysEvent) => parts.bus.publish(event),
          },
        }),
  });

  const approvals = createApprovals({
    agents,
    shelf,
    running,
    home: parts.paths.agent,
    retryFile: retryFilePath(parts.paths),
    ask: (question, options) => control.ask(question, options),
    spokenApprovals: parts.config.conversation.spokenApprovals,
    log,
    note: (line) => recent.recordNote(line),
    now: () => now().getTime(),
  });

  const asking = createAsking({
    listeners: parts.listeners,
    conductor,
    agents,
    conversation,
    recent,
    sayNow,
    speakerFor,
    listenForAnswer: parts.listenForAnswer,
    showTranscripts: parts.showTranscripts === true,
    nameOf,
    log,
    now: () => now().getTime(),
  });

  // A device new to the home is offered once, right after a conversation.
  const newDevices =
    parts.places === undefined
      ? undefined
      : createNewDevices({
          places: parts.places,
          nearby: parts.nearby,
          setUp: parts.setUpDevice,
          ask: (question, deviceId, timeoutMs) =>
            asking.ask(question, { deviceId, timeoutMs, yours: true }),
          say: (text, deviceId) => speak(text, deviceId),
          file: join(parts.paths.home, KNOWN_DEVICES_FILE),
          log,
          now: () => now().getTime(),
          // The pause after a conversation is taken once, below, for both.
          pauseMs: 0,
        });
  // A device picked for a place that can't be reached is said, once, after a conversation.
  const missingDevices =
    parts.places === undefined
      ? undefined
      : createMissingDevices({
          places: parts.places,
          say: (text, deviceId) => speak(text, deviceId),
          log,
          now: () => now().getTime(),
        });
  // A mistake in config.json is said after a conversation, with an offer to fix it.
  const configNotice = createConfigNotice({
    ask: (question, deviceId, timeoutMs) =>
      asking.ask(question, { deviceId, timeoutMs, yours: true }),
    say: (text, deviceId) => speak(text, deviceId),
    handToAgent: parts.handToAgent,
    file: parts.paths.config,
    lastGood: lastGoodConfigPath(parts.paths.config),
    log,
  });
  configNotice.problem(parts.configMistake);
  /**
   * After a conversation: a mistake in config.json is said first, then a picked device that is
   * gone, else a new device is offered.
   */
  /** What Varys says after the last conversation, which stopping waits for. */
  let afterLast: Promise<void> = Promise.resolve();
  /** Said once, after the first conversation. */
  let voiceProblem = parts.voiceProblem;
  let stopping = false;
  const afterConversation = async (deviceId: string) => {
    await new Promise((resolve) => {
      // So it isn't said over the conversation's last words.
      setTimeout(resolve, parts.afterConversationMs ?? AFTER_CONVERSATION_MS).unref?.();
    });
    if (stopping) return;
    if (await configNotice.afterConversation(deviceId)) return;
    if (stopping) return;
    if (voiceProblem !== undefined) {
      const line = voiceProblem;
      voiceProblem = undefined;
      log("telling the user what is wrong with the voice");
      await speak(line, deviceId);
      return;
    }
    try {
      if (await missingDevices?.afterConversation(deviceId)) return;
    } catch (error) {
      log(`telling of a missing device failed: ${errorMessage(error)}`);
    }
    if (stopping) return;
    await newDevices?.afterConversation(deviceId);
  };

  const sessions = createSessionHooks({ agents, shelf, switchboard, approvals, conversation, log });

  const control: ControlHandlers = {
    say: async (text, deviceId, agent, urgency) => {
      if (agent === undefined) {
        await speak(text, deviceId);
        return undefined;
      }
      agents.spoke(agent);
      conversation.add(speakerName(agent.name), text);
      const delivered = await switchboard.deliver(agent, text, urgency ?? "reply", deviceId);
      return delivered === "said" ? undefined : delivered;
    },
    look: async (deviceId, options = {}) => {
      const camera = cameraFor(deviceId);
      if (options.spoke === true) {
        const kept = spokeFrames.get(camera);
        const age = kept === undefined ? undefined : now().getTime() - kept.at;
        if (kept === undefined || age === undefined || age > spokeFrameMs) {
          throw new Error(
            "Varys has no picture from when the user last spoke there in the last minute. Look without spoke for the camera's picture now.",
          );
        }
        const seconds = Math.round(age / 1000);
        return {
          jpeg: kept.jpeg,
          note: `The camera's picture from when the user last spoke, ${seconds} s ago.`,
        };
      }
      if (options.sharp === true) return takeStill(parts.sensors.frames, camera, log);
      return { jpeg: await parts.sensors.frames.latestFrame(camera) };
    },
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
        instead,
      };
    },
    ask: async (question, options) => {
      const chat = options.agent === undefined ? undefined : agents.get(options.agent.id);
      // Nobody here to answer: asked once they're back, and the answer goes to the chat then.
      if (chat !== undefined && switchboard.keepQuestion(chat, question)) return keptQuestion;
      const answer = await asking.ask(question, options);
      if (answer !== "" || chat?.socket === undefined || options.signal?.aborted === true) {
        return answer;
      }
      // No answer in time: one that comes a little later still goes to the chat.
      switchboard.awaitAnswer(chat, question);
      return answerLater;
    },
    approve: (request, signal) => approvals.approve(request, signal),
    allowed: (step) => approvals.allowed(step),
    notify: async (source, message) => {
      parts.bus.publish({ type: "agent_notification", source, message, at: timestampNow() });
    },
    emit: async ({ deviceId, ...request }) => {
      // Given a device, the event happened in its place, and its picture comes from it.
      const place =
        deviceId === undefined ? undefined : (parts.places?.placeOf(deviceId) ?? deviceId);
      const device = place === deviceId ? undefined : deviceId;
      parts.bus.publish({
        type: "custom",
        ...request,
        deviceId: place,
        device,
        at: timestampNow(),
      });
    },
    tell: (text, to, talk) => switchboard.tell(text, to, talk),
    when: (request, signal) => waits.when(request, signal),
    watches: () => waits.list(),
    cancelWhen: (event) => waits.cancel(event),
    checkIn: (checkIn) => sessions.checkIn(checkIn),
    checkOut: (id, origin) => sessions.checkOut(id, origin),
    status: (update) => sessions.status(update),
    agents: async (withinMs) => (withinMs === undefined ? agents.list() : agents.active(withinMs)),
    rename: (who, name) => sessions.rename(who, name),
    use: async (role, device, place) => {
      if (parts.places === undefined) throw new Error("Varys has no devices to pick from yet.");
      return parts.places.choose(role, device, place);
    },
    places: async () => parts.places?.list() ?? [],
    nearby: async () => parts.nearby?.() ?? [],
    letGo: async () => (await parts.onLetGo?.()) ?? true,
    reset: async () => {
      for (const listener of parts.listeners) listener.reset?.();
      await parts.onReset?.();
      log("started fresh: the next request begins a new conversation");
    },
  };

  return {
    control,
    configProblem: (mistake) => configNotice.problem(mistake),
    afterConversation: (deviceId) => {
      afterLast = afterLast.then(() => afterConversation(deviceId)).catch(() => {});
    },
    speak,
    startSpeech: (deviceId, options) => startSpeech(deviceId, options),
    stopSpeaking,
    sayingOn,
    saidOn,
    routines: () => routines,
    nextRuns: () => scheduler.upcoming(),
    waitingFor: () => [
      ...new Set([
        ...waits.events(),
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
          log(`listing devices failed: ${errorMessage(error)}`),
        );
      });
      if (stopDeviceChanges !== undefined) {
        cleanups.push(stopDeviceChanges);
      }
      every(parts.routinePollMs ?? 5000, refreshRoutines, "loading routines");
      every(parts.devicePollMs ?? 3000, refreshDevices, "listing devices");
      if (newDevices !== undefined) {
        every(60_000, () => newDevices.look(), "noting the devices found");
      }
      if (missingDevices !== undefined) {
        every(30_000, async () => missingDevices.look(), "noting the devices gone");
      }
      if (parts.openSessions !== undefined) {
        const read = parts.openSessions;
        const census = async () => {
          for (const { harness, sessions, readAt } of await read(reading.signal)) {
            const { ended, asking } = agents.census(harness, sessions, readAt);
            for (const session of ended) shelf.session(session);
            for (const session of asking) void switchboard.waitsForAnswer(session);
          }
        };
        census().catch((error: unknown) =>
          log(`reading the open sessions failed: ${errorMessage(error)}`),
        );
        every(parts.sessionPollMs ?? 30_000, census, "reading the open sessions");
      }
      every(sightSampleMs, () => waits.look(), "looking for what a wait wants to see");
    },

    async stop() {
      reading.abort();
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
      stopping = true;
      asking.stop();
      await afterLast;
      await runner.close();
      await conductor.settled();
      await recent.flush();
      await shelf.flush();
      // A yes dies with Varys; the file would only make every tool call start Node.
      await approvals.close();
      await waits.saved();
    },
  };
}
