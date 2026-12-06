import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { varysPluginOn } from "../agents/claude-plugin.js";
import type { AgentKind } from "../agents/kind.js";
import {
  agentKinds,
  agentLabel,
  agentShortLabel,
  allSessionAgents,
  loginAdvice,
  noAgentId,
} from "../agents/kinds.js";
import {
  accessibilityAdvice,
  accessibilitySettings,
  appRunningVarys,
  checkPermission,
  hasAccessibility,
  switchAdvice,
} from "../agents/mac-access.js";
import { createRunQueue } from "../agents/run-queue.js";
import { createCensus, processTable } from "../chats/census.js";
import { openedChatNote, openNewChat } from "../chats/desktop-app.js";
import { processAlive } from "../chats/harness.js";
import { createMomentJudge } from "../chats/moment-judge.js";
import { createProjects, savedSessions } from "../chats/projects.js";
import { otherSessionsNote } from "../chats/switchboard-words.js";
import { createControlClient } from "../control/control-client.js";
import { startControlServer } from "../control/control-server.js";
import { createConductor } from "../conversation/conductor.js";
import { createConversationTasks } from "../conversation/conversation-tasks.js";
import { clockTime } from "../core/clock.js";
import { createEventBus } from "../core/event-bus.js";
import { timestampNow } from "../core/events.js";
import { guardProcess } from "../core/last-resort.js";
import { type Output, UsageError } from "../core/output.js";
import { placeTasksFolder, type VarysPaths } from "../core/paths.js";
import type { Agent, DeviceListener } from "../core/providers.js";
import { createTraceFile } from "../core/trace-file.js";
import { errorMessage } from "../core/unknown.js";
import { createDayBook, dayBookFile } from "../memory/day-session.js";
import { profileFileName, readProfile } from "../memory/profile.js";
import { ensureAgentWorkspace } from "../memory/workspace.js";
import { createLessons, type Lessons } from "../senses/lessons.js";
import { createMoment } from "../senses/moment.js";
import { createObserver, type Observer } from "../senses/observation.js";
import { createSightJudge } from "../senses/sight-judge.js";
import { waitingLine } from "../senses/watches.js";
import {
  COMPUTER_AUDIO_DEVICE_ID,
  COMPUTER_AUDIO_NAME,
  startComputerAudio,
} from "../sensors/computer-audio.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME, startMacAudio } from "../sensors/mac-audio.js";
import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";
import { createScreen } from "../sensors/screen.js";
import { createScreenContext, screenWords } from "../sensors/screen-context.js";
import { createScreenControl, ScreenError } from "../sensors/screen-control.js";
import { computerScreenHands } from "../sensors/screen-hands.js";
import { localName } from "../server/network.js";
import { startServer } from "../server/start.js";
import {
  ConfigError,
  keepCameraNews,
  keepCastSpeaker,
  keepSatelliteNews,
  loadConfig,
  type parseAppConfig,
  savePlaceChoice,
} from "../setup/config.js";
import { defaultCliCommand } from "../setup/doctor.js";
import { hookLocations, hookStatus } from "../setup/hooks.js";
import { type ModelInstaller, modelInstallers } from "../setup/models.js";
import {
  agentSettingsFiles,
  repairAgentSettings,
  repairRecordedNode,
} from "../setup/repair-paths.js";
import { consoleOverHttps } from "../setup/trust.js";
import {
  behindWarning,
  type CheckoutVersion,
  checkoutVersion,
  staleBuildWarning,
  versionWords,
} from "../setup/version.js";
import { attachFrame, removeLeftoverFrames, removeOldPictures } from "../vision/capture.js";
import { parseVisionConfig } from "../vision/config.js";
import { closingTone } from "../voice/chime.js";
import { spokenLanguage } from "../voice/config.js";
import { followAddedDevices } from "./added-devices.js";
import { type App, createApp, type Device } from "./app.js";
import { watchComputerUse } from "./at-computer.js";
import { agentsNeedingLogin, recordLogin } from "./login-state.js";
import { repairModels } from "./repair-models.js";
import { startSight } from "./sight.js";
import { startSounds } from "./sounds.js";
import { noSenses, startBanner } from "./start-banner.js";
import { createViewSource } from "./view-source.js";
import { startVoice } from "./voice.js";

// What `varys start` does, and the best file to read to see how Varys fits together. It reads
// config.json and starts the server (devices and places), the agents, sight (sight.ts), sounds
// (sounds.ts) and the voice (voice.ts), builds the running app from them (`createApp`), opens the
// control endpoint the command line and the MCP server use, and runs until it is stopped.

export interface StartOptions {
  port?: number;
  verbose: boolean;
}

export interface StartContext {
  paths: VarysPaths;
  output: Output;
  env: NodeJS.ProcessEnv;
  /** Resolves when Varys should stop; Ctrl+C, SIGTERM or SIGHUP unless given. */
  stop?: Promise<void>;
  /** Which commit runs and how far behind the newest; asks git unless given, for tests. */
  version?: () => Promise<CheckoutVersion | undefined>;
  /** The models this config needs, fetched again when missing; the real ones unless given. */
  models?: (config: unknown, paths: VarysPaths) => Promise<ModelInstaller[]>;
}

export function parseStartArgs(args: string[]): StartOptions {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string" },
      verbose: { type: "boolean", default: false },
    },
  });
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new UsageError("--port must be a number between 1 and 65535");
  }
  return { port, verbose: values.verbose };
}

/** The agents Varys runs in `cwd`, by id: its own folder, or a project's for a task started there. */
function agents(
  config: ReturnType<typeof parseAppConfig>,
  kinds: readonly AgentKind[],
  cwd: string,
  language: string | undefined,
): Record<string, Agent> {
  const shared = { maxUnaskedRunsPerHour: config.agent.maxUnaskedRunsPerHour };
  const cli = defaultCliCommand();
  return Object.fromEntries(
    kinds.map((kind) => [
      kind.id,
      createRunQueue(
        kind.create({
          cwd,
          cli,
          settings: config.agent.settings[kind.id] ?? {},
          language,
        }),
        shared,
      ),
    ]),
  );
}

/**
 * What Varys has started, to close again in the reverse order. One way out, whether Varys stops
 * or a step of its start fails, so a failed start leaves nothing running either.
 */
function createShutdown(warn: (line: string) => void) {
  const steps: { what: string; close: () => unknown }[] = [];
  return {
    /** Closes `what` on the way out. Returns a function that drops the step, for a part that takes it over. */
    defer(what: string, close: () => unknown): () => void {
      const step = { what, close };
      steps.push(step);
      return () => {
        const index = steps.indexOf(step);
        if (index !== -1) steps.splice(index, 1);
      };
    },
    /** Runs every step, newest first; one that fails is reported, and the rest still run. */
    async run(): Promise<void> {
      for (const step of steps.splice(0).reverse()) {
        try {
          await step.close();
        } catch (error) {
          warn(`Could not stop ${step.what}: ${errorMessage(error)}`);
        }
      }
    },
  };
}

/**
 * Runs Varys until interrupted: the HTTPS server for the console and phones, person detection,
 * the wake word and spoken commands, routines with the coding agent, and speech output.
 */
export async function start(options: StartOptions, context: StartContext): Promise<number> {
  const shutdown = createShutdown((line) => context.output.out(`  ! ${line}`));
  try {
    return await runVarys(options, context, shutdown.defer);
  } finally {
    await shutdown.run();
  }
}

/** Starts every part, each closing on the way out through `defer`, and runs until told to stop. */
async function runVarys(
  options: StartOptions,
  context: StartContext,
  defer: (what: string, close: () => unknown) => () => void,
): Promise<number> {
  const { paths, output, env } = context;
  // A second Varys would hear the same microphone, run every routine twice and write over the
  // first one's files, such as when schedules last ran.
  const runningAlready = await createControlClient(paths)
    .sensors()
    .then(
      () => true,
      () => false,
    );
  if (runningAlready) {
    throw new UsageError(
      "Varys is already running. Stop it first with `varys stop`, or Ctrl+C where it runs.",
    );
  }
  // The control server is what tells a later `varys start` that Varys still runs, and what
  // `varys stop` waits on, so it closes last, once everything else has stopped.
  let closeControl = async () => {};
  defer("the control server", () => closeControl());
  // Everything printed also goes to today's trace file, with what --verbose would add.
  const traceFile = createTraceFile({
    dir: paths.logs,
    onError: (problem) => output.out(`  ! Could not write the trace file: ${problem}`),
  });
  const print = (line: string) => {
    output.out(line);
    traceFile.write(line);
  };
  // Asked now, while the rest starts, so the fetch adds no wait.
  const versionCheck = (
    context.version ?? (() => checkoutVersion({ env: context.env, fetch: true }))
  )();
  /** How many `!` lines were printed before Varys runs, for the banner's last word. */
  let problems = 0;
  const warn = (line: string) => {
    problems += 1;
    output.out(`  ! ${line}`);
  };
  // A failure nothing catches is written to the trace, and a failed promise doesn't stop Varys.
  defer(
    "the last-resort guard",
    guardProcess({
      log: (line) => {
        output.out(`  ! ${line}`);
        traceFile.write(line);
      },
    }),
  );

  // A mistake in config.json doesn't stop Varys: it runs on the last copy that worked.
  const { raw, config, mistake } = await loadConfig(paths.config);
  if (mistake !== undefined) {
    warn(
      `config.json has a mistake, so Varys runs on the last settings that worked until it's fixed: ${mistake.split("\n").slice(0, 3).join(" ")}`,
    );
  }
  await ensureAgentWorkspace(paths);
  for (const place of Object.keys(config.places)) {
    await mkdir(placeTasksFolder(paths, place), { recursive: true, mode: 0o700 });
  }
  await removeLeftoverFrames(paths.agent);
  await removeOldPictures(paths.frames);

  traceFile.write(`\n==== Varys started ${new Date().toString()}`);
  print("Starting Varys…");
  // A Node or Varys update may have taken away the paths agents' hooks run Varys with.
  const [node, main] = defaultCliCommand();
  if (node !== undefined && main !== undefined) {
    await repairAgentSettings({
      files: agentSettingsFiles(env, env.HOME || homedir()),
      node,
      main,
      log: (line) => print(`  ${line}`),
    });
    await repairRecordedNode(join(paths.home, "node-path"), node);
  }
  // A model missing or cut short, e.g. by a setup stopped partway, is fetched again first.
  await repairModels(await (context.models ?? modelInstallers)(raw, paths), print, warn);
  // One owner for each device's speaker and microphone.
  const conductor = createConductor();
  const server = await startServer({
    // A place keeps the microphone a conversation is on until it is over.
    steady: (place) => conductor.state(place) === "idle",
    home: paths.home,
    localName: await localName(),
    // A computer renamed while Varys runs keeps its phones and its certificate.
    findLocalName: () => localName(),
    secureConsole: await consoleOverHttps(paths.home),
    port: options.port,
    places: config.places,
    savePlace: (place, role, device) => savePlaceChoice(paths.config, place, role, device),
    log: (line) => print(`  server: ${line}`),
    addedDevices: config.addedDevices,
    castSpeakers: config.castSpeakers,
    findSpeakers: config.findSpeakers,
    findCameras: config.findCameras,
    keepCastSpeaker: (news) => keepCastSpeaker(paths.config, news),
    keepCameras: (news) => keepCameraNews(paths.config, news),
    keepSatellites: (news) => keepSatelliteNews(paths.config, news),
    ...(config.macAudio && process.platform === "darwin"
      ? { macAudio: startMacAudio(join(paths.home, "bin"), (line) => print(`  ${line}`)) }
      : {}),
    ...(config.computerAudio !== undefined &&
    (process.platform === "linux" || process.platform === "win32")
      ? {
          computerAudio: startComputerAudio({
            binDir: join(paths.home, "bin"),
            settings: config.computerAudio,
            log: (line) => print(`  ${line}`),
          }),
        }
      : {}),
  });
  defer("the server", () => server.close());
  /** The running app, once it is made; parts started before it reach it through this. */
  let app: App | undefined;
  // A device added to config.json, by `varys devices add`, an agent or by hand, is used at once.
  const stopFollowing = followAddedDevices({
    path: paths.config,
    current: config.addedDevices,
    apply: (added) => server.setAddedDevices(added),
    log: (line) => print(`  ${line}`),
    problem: (now) => app?.configProblem(now),
  });
  defer("following config.json's devices", stopFollowing);
  const bus = createEventBus({
    onHandlerError: (error, event) => warn(`handling ${event.type} failed: ${errorMessage(error)}`),
  });
  // What a device says happened, such as a doorbell pressed, for the routines and waits on it.
  defer(
    "device events",
    server.onDeviceEvent((sent) => {
      try {
        bus.publish({
          type: "custom",
          name: sent.name,
          source: sent.deviceName,
          data: sent.data,
          deviceId: sent.place,
          device: sent.device,
          at: timestampNow(),
        });
      } catch (error) {
        warn(`${sent.deviceName} sent an event Varys couldn't take: ${errorMessage(error)}`);
      }
    }),
  );
  const listeners: DeviceListener[] = [];
  // Closed here until the app takes them over.
  const handOverListeners = defer("the listeners", () => {
    for (const listener of listeners) listener.close();
  });
  const status = noSenses();
  /** When Varys last heard the user and stayed quiet, and why, for the terminal view. */
  let stayedQuiet: { at: number; why: string } | undefined;
  const screen = createScreen();
  // What the screen shows the user, read as a conversation starts listening, so the turn knows
  // what "this" is without waiting for it.
  const onScreen = createScreenContext({
    focus: () => screen.focus(),
    idleMs: () => screen.idleMs(),
  });
  conductor.onChange((deviceId, state) => {
    app?.trace(`${app.nameOf(deviceId)} is ${state}`);
    if (state === "talking") onScreen.refresh();
  });

  const vision = asConfigError(() => parseVisionConfig((raw as { vision?: unknown }).vision ?? {}));
  /** Lessons that learn the user's voice and face on purpose; made once the app is. */
  let lessons: Lessons | undefined;
  const sight = await startSight({
    vision,
    home: paths.home,
    configFile: paths.config,
    frames: server.frames,
    places: server.places,
    frameStats: (deviceId) => server.frameStats(deviceId),
    bus,
    verbose: options.verbose,
    print,
    warn,
    app: () => app,
    trace: (line) => traceFile.write(line),
  });
  if (sight.listener !== undefined) listeners.push(sight.listener);
  status.sees.push(...sight.sees);

  /** Watches for the `watch` tool, once they can be made; a conversation can end them early. */
  let watcher: Observer | undefined;
  sight.downloadFaces();
  // Everyday sounds, such as a doorbell or a smoke alarm, heard on this computer.
  const hearing = config.sounds.enabled
    ? await startSounds({
        listen: config.sounds.listen,
        modelsDir: paths.models,
        bus,
        microphones: server.microphones,
        speaking: server.speaking,
        print,
        warn,
        app: () => app,
      })
    : undefined;
  const sounds = hearing?.watcher;
  /** Whether the sound detector has loaded, so what a microphone hears means something. */
  const soundsReady = () => hearing?.ready() ?? false;
  if (hearing !== undefined) {
    listeners.push(hearing.listener);
    status.hears.push(...hearing.hears);
  }

  // The language the user speaks with Varys: answers and the live voice use it too.
  const language = spokenLanguage(raw)?.name;
  // The built-in agents and any the user added in config.json.
  const kinds = agentKinds(config.agent.custom);
  const agentMap = agents(config, kinds, paths.agent, language);
  const defaultAgent = agentMap[config.agent.default];
  // With `agent.default: "none"` Varys starts no agent: the user's own sessions use its tools.
  const ownAgent = config.agent.default === noAgentId ? undefined : config.agent.default;
  // The folders the user works in, from Claude Code's history: requests about one run there.
  const projects = createProjects({
    file: join(paths.agent, "projects.md"),
    exclude: [paths.agent, paths.home],
  });
  await projects
    .refresh()
    .catch((error: unknown) => warn(`Could not list projects: ${errorMessage(error)}`));
  const projectRefresh = setInterval(() => void projects.refresh().catch(() => {}), 10 * 60_000);
  projectRefresh.unref();
  defer("listing projects", () => clearInterval(projectRefresh));
  // Claude's side of conversations: Varys's own folder, and projects where a task starts.
  /** The live picture of the room, once the senses are up. */
  let room = () => "";
  const tasks = createConversationTasks({
    projects,
    savedSessions: (folder) => savedSessions(folder),
    // Project requests go into Claude Code chats the user can open once Varys's hooks are in
    // it, from the Varys plugin or its settings: they tell Varys when such a chat finishes, and
    // how to reach it.
    visibleChats: async () =>
      (await varysPluginOn(env)) || (await hookStatus(hookLocations(env))).claude,
    app: () => app,
    agentIn: (folder) =>
      (folder === paths.agent ? agentMap : agents(config, kinds, folder, language))[
        config.agent.default
      ],
    home: paths.agent,
    // One conversation a day in Varys General, which a restart carries on.
    day: createDayBook({
      file: dayBookFile(paths),
      warn: (line) => (app === undefined ? print(`  ${line}`) : app.log(line)),
    }),
    agentName: config.agent.default,
    tools: config.agent.conversationTools,
    profile: () => readProfile(join(paths.memory, profileFileName)),
    places: server.places,
    room: () => room(),
    screen: () => onScreen.read(),
    placeFolders: () =>
      Object.values(config.places).flatMap((place) =>
        place.folders === "all" ? [] : place.folders,
      ),
  });
  // The agent kept warm for conversations would outlive Varys, and keep it from exiting.
  defer("the conversations' agents", () => tasks.close());

  /** When Varys last moved something on the screen for the user. */
  let actedAt = Number.NEGATIVE_INFINITY;
  /** When Varys's hands on the screen started their moves now going on, if any are. */
  let actingSince: number | undefined;
  /** When they last stopped. */
  let handsUntil = Number.NEGATIVE_INFINITY;
  const voice = await startVoice({
    raw,
    env,
    paths,
    conversation: config.conversation,
    verbose: options.verbose,
    server,
    conductor,
    bus,
    tasks,
    agent:
      ownAgent === undefined
        ? undefined
        : { label: agentLabel(ownAgent, kinds), shortLabel: agentShortLabel(ownAgent, kinds) },
    language,
    sight,
    app: () => app,
    watcher: () => watcher,
    lessons: () => lessons,
    onStayedQuiet: (why) => {
      stayedQuiet = { at: Date.now(), why };
    },
    print,
    warn,
    trace: (line) => traceFile.write(line),
    actedSince: (since) => actedAt >= since,
  });
  const { textToSpeech, answers, yourVoice, voiceOff, tape } = voice;
  if (tape !== undefined) defer("the tape", () => tape.close());
  status.speaks.push(...voice.speaks);
  status.hears.push(...voice.hears);
  if (voice.listener !== undefined) listeners.push(voice.listener);
  /** Whether the user can talk to Varys, so today's conversation is worth starting ahead. */
  const talks = voice.listener !== undefined;

  if (ownAgent === undefined) {
    traceFile.write(`  agent: none, folder ${paths.agent}`);
    status.answers.push("no agent of its own: your sessions use Varys's tools");
  } else {
    const agentModel = config.agent.settings[ownAgent]?.model;
    traceFile.write(
      `  agent: ${ownAgent}, model ${agentModel ?? "its default"}, folder ${paths.agent}`,
    );
    const availability = await defaultAgent?.available();
    const needsLogin = await agentsNeedingLogin(paths.state);
    if (availability?.ok && needsLogin[ownAgent] !== undefined) {
      warn(`${loginAdvice(ownAgent, kinds)} (its last run failed to log in).`);
    } else if (availability?.ok) {
      status.answers.push(`${agentLabel(ownAgent, kinds)} ready`);
    } else {
      warn(`${agentLabel(ownAgent, kinds)}: ${availability?.reason ?? "not configured"}`);
    }
  }

  // The console on this computer streams as its own device, which is never in the paired list.
  const physicalDevices = (): Device[] => [
    ...(server.sensorStatus(MAC_AUDIO_DEVICE_ID) === undefined
      ? []
      : [{ id: MAC_AUDIO_DEVICE_ID, name: MAC_AUDIO_NAME }]),
    ...(server.sensorStatus(COMPUTER_AUDIO_DEVICE_ID) === undefined
      ? []
      : [{ id: COMPUTER_AUDIO_DEVICE_ID, name: COMPUTER_AUDIO_NAME }]),
    { id: COMPUTER_DEVICE_ID, name: "This computer" },
    ...server.devices.list().map(({ id, name }) => ({ id, name })),
    ...server.addedDevices().map(({ id, name }) => ({ id, name })),
    ...server.castSpeakers(),
    ...server.dlnaSpeakers(),
  ];
  // Listeners follow places: each hears its microphone, looks through its camera and speaks
  // through its speaker, whichever devices those are right now.
  const listPlaces = async (): Promise<Device[]> =>
    server.places.list().map(({ id, name }) => ({ id, name }));

  // The keyboard and mouse in use say the user is at the computer, so it speaks while they are.
  defer(
    "watching the keyboard and mouse",
    watchComputerUse({
      idleMs: () => screen.idleMs(),
      userAt: (deviceId, at) => server.places.userAt(deviceId, at),
      working: () => server.places.ids().some((place) => conductor.state(place) === "working"),
      // Varys's own moves on the screen are input too, made while or just before they ended.
      ownUse: (at) =>
        (actingSince !== undefined && at >= actingSince) || Math.abs(at - handsUntil) < 2000,
    }),
  );
  // Varys's hands on this computer's screen, for agents doing what the user asks out loud.
  const screenControl = createScreenControl(
    computerScreenHands({ binDir: join(paths.home, "bin"), log: (line) => app?.log(line) }),
  );
  defer("the screen helper", () => screenControl.close());
  // Varys General judges when the user hears what a chat says unasked, with a run of its own
  // so it never waits behind a conversation or a routine.
  const judgeAgent =
    ownAgent === undefined ? undefined : agents(config, kinds, paths.agent, language)[ownAgent];
  // A wait to see something asks about a camera frame with a run of its own too, so a busy
  // camera never holds up judging when to speak.
  const sightAgent =
    ownAgent === undefined ? undefined : agents(config, kinds, paths.agent, language)[ownAgent];
  const frameFile = async (deviceId: string) => {
    const { frame, release } = await attachFrame(vision.look, {
      frames: server.frames,
      deviceId,
      workDir: paths.agent,
    });
    return { path: frame.path, release };
  };
  app = createApp({
    room: () => room(),
    ...(judgeAgent === undefined
      ? {}
      : {
          judgeMoment: createMomentJudge({
            agent: judgeAgent,
            profile: () => readProfile(join(paths.memory, profileFileName)),
            room: () => room(),
            clock: () =>
              `${new Date().toLocaleDateString("en-US", { weekday: "long" })} ${clockTime(Date.now())}`,
            log: (line) => app?.log(line),
          }),
        }),
    ...(sightAgent === undefined
      ? {}
      : {
          judgeSight: createSightJudge({
            agent: sightAgent,
            frameFile,
            record: (text) => app?.record(text),
          }),
        }),
    conductor,
    processAlive,
    openSessions: createCensus({
      agents: allSessionAgents(kinds),
      ownPid: process.pid,
      processes: processTable,
    }),
    onReset: () => tasks.reset(),
    onLetGo: () => tasks.letGo(),
    paths,
    config,
    bus,
    sensors: { frames: server.frames, speakers: server.speakers, microphones: server.microphones },
    listDevices: listPlaces,
    places: server.places,
    nearby: () => server.nearby(),
    // A camera the user said yes to is set up by Varys's own agent, which asks for its password.
    setUpDevice: async (request, deviceId) => {
      const today = tasks.delegate();
      if (today === undefined) {
        await app?.speak(
          "Okay. It needs its password, and I have no agent of my own to set it up.",
          deviceId,
        );
        return;
      }
      app?.log("Varys's agent is setting up a camera found on the network");
      const answer = await today(request);
      if (answer.trim() !== "") await app?.speak(answer, deviceId);
    },
    handToAgent: async (request, deviceId) => {
      const today = tasks.delegate();
      if (today === undefined) return false;
      const answer = await today(request);
      if (answer.trim() !== "") await app?.speak(answer, deviceId);
      return true;
    },
    configMistake: mistake,
    voiceProblem: voice.problem,
    screenSignals: async (agent) => {
      // The computer's own camera faces its user; a phone's elsewhere in the room doesn't.
      const atScreen = server.places
        .list()
        .find((place) => place.using.camera?.id === COMPUTER_DEVICE_ID)?.id;
      const [inFront, idleMs] = await Promise.all([
        agent.harnessPid === undefined ? undefined : screen.inFront(agent.harnessPid),
        screen.idleMs(),
      ]);
      const camera =
        atScreen === undefined ? undefined : sight.faces()?.watching(atScreen, Date.now());
      return { inFront, camera, idleMs };
    },
    onDevicesChange: (listener) => server.devices.onChange(listener),
    activity: (text, detail) => server.activity.add(text, detail),
    usage: (agent, tokens) => server.usage.record(agent, tokens),
    onLogin: (agent, ok) => {
      recordLogin(paths.state, agent, ok).catch((error: unknown) =>
        print(`  could not save the login state: ${errorMessage(error)}`),
      );
    },
    listeners,
    agents: agentMap,
    sounds,
    people: () => sight.people.names(),
    attachFrame: frameFile,
    log: print,
    showTranscripts: options.verbose,
    traceRoutines: options.verbose,
    traceFile: (text) => traceFile.write(text),
    textToSpeech,
    listenForAnswer: answers?.listen,
  });
  const learner = app;
  const ending = closingTone();
  const teach = createLessons({
    voice: () => yourVoice ?? { off: voiceOff },
    faces: () => {
      const faces = sight.faces();
      return faces === undefined
        ? { off: sight.facesOff() }
        : { faces, loading: sight.facesLoading() };
    },
    people: sight.people,
    conductor,
    places: () =>
      server.places.list().map((place) => ({
        id: place.id,
        name: place.name,
        microphone: place.using.microphone !== undefined,
        camera: place.using.camera !== undefined,
      })),
    say: (text, place) => learner.speak(text, place, { exact: true }),
    speaking: (place) => server.speaking.isSpeaking(place),
    done: (place) => {
      void server.speakers
        .play(
          place,
          (async function* () {
            yield ending;
          })(),
        )
        .catch(() => {});
    },
    log: (line) => learner.log(line),
  });
  lessons = teach;
  const heard = sounds;
  const view = createViewSource({
    app: () => app,
    places: server.places,
    microphones: server.microphones,
    conductor,
    log: () => server.activity.entries(),
    marks: () => server.activity.marks(),
    sensorStatus: (deviceId) => server.sensorStatus(deviceId),
    frames: server.frames,
    consoleUrl: server.consoleUrl,
    tokensToday: () => server.tokensToday(),
    stayedQuiet: () => stayedQuiet,
    ...(heard === undefined ? {} : { hearing: (place: string) => heard.hearing(place) }),
    faces: {
      boxes: (deviceId, at) => sight.faces()?.boxes(deviceId, at) ?? [],
      ready: () => sight.faces()?.ready() ?? false,
    },
  });
  defer("the view", () => view.close());
  // The live picture of the moment, fused from every sense, for the `now` tool.
  const moment = createMoment({
    bus,
    places: server.places,
    sensorStatus: (deviceId) => server.sensorStatus(deviceId),
    eventSenders: () => server.eventSenders(),
    conductor,
    seesPeople: () => sight.seesPeople(),
    things: (place) => sight.thingsInView(place),
    faces: {
      describe: (deviceId, at) => sight.faces()?.describe(deviceId, at),
      ready: () => sight.faces()?.ready() ?? false,
    },
    ...(heard === undefined
      ? {}
      : {
          hearing: (place: string) => (soundsReady() ? heard.hearing(place) : undefined),
          heardAs: (name: string) => heard.heardAs(name),
        }),
    speaking: (place) => server.speaking.isSpeaking(place),
  });
  defer("the moment", () => moment.close());
  room = () => moment.describe();
  // Watching for a while and reporting back, for the `watch` tool.
  const observer = createObserver({
    places: server.places,
    frames: server.frames,
    sensorStatus: (deviceId) => server.sensorStatus(deviceId),
    detections: (listener) => sight.onDetection(listener),
    faces: {
      boxes: (deviceId, at) => sight.faces()?.boxes(deviceId, at) ?? [],
      ready: () => sight.faces()?.ready() ?? false,
    },
    ...(heard === undefined
      ? {}
      : { hearing: (place: string) => (soundsReady() ? heard.hearing(place) : undefined) }),
    sensed: (since, place) => moment.sensed(since, place),
    screen: {
      capture: () => screen.capture(),
      frontApp: () => screen.frontApp(),
      idleMs: () => screen.idleMs(),
      // Without the switch, macOS gives a picture of the desktop alone, or none.
      refusal: async () =>
        (await checkPermission("screen")) === false
          ? `Varys isn't allowed to see the screen: ${switchAdvice(appRunningVarys(), "Screen & System Audio Recording")}, then quit that app and open it again.`
          : undefined,
    },
  });
  watcher = observer;
  server.setLive(() => view.live());
  server.setEye(() => view.eye());
  // Stopped over the control endpoint by the live view and setup, which on Windows can't send
  // Varys a signal it hears: there, a signal ends the process on the spot.
  let stopAsked = () => {};
  const asked = new Promise<void>((resolve) => {
    stopAsked = resolve;
  });
  const control = await startControlServer(
    {
      ...app.control,
      stop: () => stopAsked(),
      view: () => view.snapshot(),
      now: async ({ place, minutes, caller }) => {
        // The screen and the sessions belong to no place: they come with the picture of every place.
        const read = place === undefined ? await onScreen.readNow() : undefined;
        const sessions =
          place === undefined
            ? (await app.control.agents()).filter((agent) => agent.id !== caller)
            : [];
        return [
          moment.describe(place, minutes === undefined ? {} : { minutes }),
          read === undefined ? "" : screenWords(read),
          otherSessionsNote(sessions),
          waitingLine(await app.control.watches()),
        ]
          .filter((part) => part !== "")
          .join("\n");
      },
      observe: async (request, signal) => {
        const result = await observer.observe(request, signal);
        app?.log(
          `watched ${request.screen === true ? "the screen" : (request.place ?? "the camera")} for ${request.seconds} s, ${result.frames.length} key frames`,
        );
        return {
          text: result.text,
          frames: result.frames.map((frame) => ({
            at: frame.at,
            note: frame.note,
            image: Buffer.from(frame.jpeg).toString("base64"),
          })),
        };
      },
      pair: () => server.pairingLinks(),
      handOff:
        tape === undefined
          ? (project, request, sameChat, name) => tasks.handOff(project, request, sameChat, name)
          : tape.handOff((project, request, sameChat, name) =>
              tasks.handOff(project, request, sameChat, name),
            ),
      screen: async (steps) => {
        try {
          actingSince = Date.now();
          try {
            const done = await screenControl.run(steps);
            actedAt = Date.now();
            return done;
          } finally {
            actingSince = undefined;
            handsUntil = Date.now();
          }
        } catch (error) {
          if (error instanceof ScreenError && error.code === "untrusted") {
            throw new Error(
              `macOS doesn't let Varys act on the screen yet: ${accessibilityAdvice(appRunningVarys(env))}. Open that page for the user with \`open "${accessibilitySettings}"\` and tell them in one line.`,
            );
          }
          throw error;
        }
      },
      openChat: async (request) => {
        const opened = await openNewChat(request, paths.agent);
        app?.log(
          opened.ok
            ? `Claude opened a new chat ${opened.where === "app" ? "in the Claude app" : "in a terminal"} for: "${request}"`
            : `couldn't open a new chat for Claude: ${opened.detail}`,
        );
        return openedChatNote(opened);
      },
      typed: async (text, signal) => {
        const today = tasks.delegate();
        if (today === undefined)
          throw new Error(
            "Varys has no agent of its own to answer in. `varys setup --agent claude-code` (or codex) gives it one.",
          );
        app?.log(`you typed to Varys: "${text}"`);
        return today(text, undefined, signal);
      },
      learn: (request, onUpdate, signal) =>
        teach.give(
          {
            what: request.what,
            place: request.place,
            say: request.say,
            name: request.name,
            forget: request.forget,
          },
          onUpdate,
          signal,
        ),
      sensors: async () =>
        physicalDevices().map(({ id, name }) => {
          const status = server.sensorStatus(id);
          return {
            name,
            connected: status !== undefined,
            camera: status?.camera ?? false,
            microphone: status?.microphone ?? false,
          };
        }),
    },
    paths,
  );
  closeControl = () => control.close();
  // From here the app closes the listeners, as it stops.
  handOverListeners();
  defer("the app", () => learner.stop());
  // Starts Claude in today's conversation now, so even the first request after a start is
  // answered by an agent that is already running and knows the day so far.
  if (talks) tasks.warm();
  // So the first "scroll down" doesn't wait for the Mac's screen helper to be built.
  if (talks) void screenControl.prepare();

  const accessible = await hasAccessibility();
  const version = await versionCheck;
  const behind = behindWarning(version) ?? staleBuildWarning(version);
  if (behind !== undefined) {
    warn(behind);
    traceFile.write(`! ${behind}`);
  }
  // Listened for before Varys says it runs, so a stop from then on is a clean one: without a
  // listener, Ctrl+C or closing the window ends the process before Varys stops what it started.
  // SIGHUP: its terminal window closed, which Node answers by ending the process on the spot.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let stopSignal = () => {};
  const stopping =
    context.stop ??
    new Promise<void>((resolve) => {
      stopSignal = () => resolve();
      for (const signal of signals) process.on(signal, stopSignal);
    });
  try {
    print("");
    for (const line of startBanner({
      senses: status,
      ...(version === undefined ? {} : { version: versionWords(version) }),
      consoleUrl: server.consoleUrl,
      phoneUrls: server.sensorUrls,
      ...(accessible === false
        ? {
            mac: `Varys's chats can't read or press anything in your apps: ${accessibilityAdvice(appRunningVarys(env))}, or run \`varys permissions\``,
          }
        : {}),
      folder: paths.agent,
      projects: projects.list().length,
      trace: traceFile.path,
      talks,
      problems,
    })) {
      print(line);
    }
    print("");

    await app.start();
    await Promise.race([asked, stopping]);
  } finally {
    // Once stopping, a second Ctrl+C is Node's again: it ends a stop that hangs.
    for (const signal of signals) process.off(signal, stopSignal);
  }
  print("Stopping Varys…");
  return 0;
}

/** A problem in config.json's vision section, as a {@link ConfigError}, so it says how to fix it. */
function asConfigError<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new ConfigError(errorMessage(error), { cause: error });
  }
}
