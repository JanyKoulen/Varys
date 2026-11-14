import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { varysPluginOn } from "../agents/claude-plugin.js";
import type { AgentKind } from "../agents/kind.js";
import {
  agentKinds,
  agentLabel,
  agentShortLabel,
  loginAdvice,
  noAgentId,
} from "../agents/kinds.js";
import { accessibilityAdvice, appRunningVarys, hasAccessibility } from "../agents/mac-access.js";
import { createRunQueue } from "../agents/run-queue.js";
import { openedChatNote, openNewChat } from "../chats/desktop-app.js";
import { processAlive } from "../chats/harness.js";
import { createProjects, savedSessions } from "../chats/projects.js";
import { startControlServer } from "../control/control-server.js";
import { createConductor } from "../conversation/conductor.js";
import { createConversationTasks } from "../conversation/conversation-tasks.js";
import { createLiveVoice } from "../conversation/live-voice.js";
import type { LiveVoiceParts } from "../conversation/live-voice-parts.js";
import { createLocalVoice } from "../conversation/local-voice.js";
import { createEventBus } from "../core/event-bus.js";
import { guardProcess } from "../core/last-resort.js";
import { type Output, UsageError } from "../core/output.js";
import { placeTasksFolder, type VarysPaths } from "../core/paths.js";
import type { Agent, DeviceListener, PersonDetection, TextToSpeech } from "../core/providers.js";
import { soundKind, soundKinds } from "../core/sounds.js";
import { createTraceFile } from "../core/trace-file.js";
import { errorMessage } from "../core/unknown.js";
import { createDayBook, dayBookFile } from "../memory/day-session.js";
import { profileFileName, readProfile } from "../memory/profile.js";
import { ensureAgentWorkspace, moveToGeneralFolder } from "../memory/workspace.js";
import { createTapeRecorder } from "../recording/tape-recorder.js";
import { createFacesInView, type FacesInView } from "../senses/faces-in-view.js";
import { createLessons, type Lessons } from "../senses/lessons.js";
import { createMoment } from "../senses/moment.js";
import { createObserver, type Observer } from "../senses/observation.js";
import { waitingLine } from "../senses/watches.js";
import {
  COMPUTER_AUDIO_DEVICE_ID,
  COMPUTER_AUDIO_NAME,
  startComputerAudio,
} from "../sensors/computer-audio.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME, startMacAudio } from "../sensors/mac-audio.js";
import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";
import { startServer } from "../server/index.js";
import { parseAppConfig, readConfigFile, savePlaceChoice } from "../setup/config.js";
import { defaultCliCommand } from "../setup/doctor.js";
import { hookLocations, hookStatus } from "../setup/hooks.js";
import {
  describeKeySource,
  findOpenAIKey,
  placeholderWarning,
  withoutEmptyKey,
} from "../setup/openai-key.js";
import {
  attachFrame,
  type ClosablePersonDetector,
  createLightWatcher,
  createObjectTracker,
  createPresenceMonitor,
  createYourFace,
  ensureModel,
  faceFileName,
  faceModels,
  isModelInstalled as isVisionModelInstalled,
  loadFaceSamples,
  loadPersonDetector,
  objectChangeEvent,
  parseVisionConfig,
  presenceSettings,
  removeLeftoverFrames,
  type ThingInView,
} from "../vision/index.js";
import { type AnswerCapture, createAnswerCapture } from "../voice/answer-capture.js";
import { closingTone, heardTone, wakeChime, workingTone } from "../voice/chime.js";
import { createEars, type Ears } from "../voice/hearing.js";
import {
  createLiveConversation,
  createSoundWatcher,
  createWakeWord,
  installModel,
  isModelInstalled,
  loadSoundTagger,
  parseVoiceConfig,
  type SoundTagger,
  type SoundWatcher,
  soundTaggerModel,
  spokenLanguage,
} from "../voice/index.js";
import { connectWebSocket } from "../voice/live-conversation/openai.js";
import { createMicDiagnostics, observeMicrophones } from "../voice/mic-diagnostics.js";
import { unheardSpeech } from "../voice/speech.js";
import { loadSpeechDetectors } from "../voice/speech-detector.js";
import { openYourVoice, voiceFileName, type YourVoice } from "../voice/your-voice.js";
import { type App, createApp, type Device } from "./app.js";
import { describeCamera } from "./camera-stats.js";
import { agentsNeedingLogin, recordLogin } from "./login-state.js";
import { noSenses, startBanner } from "./start-banner.js";
import { createViewSource } from "./view-source.js";
import { chooseVoice } from "./voice-setup.js";

export interface StartOptions {
  port?: number;
  verbose: boolean;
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
  return { ...(port === undefined ? {} : { port }), verbose: values.verbose };
}

/** The agents Varys runs in `cwd`, by id: its own folder, or a project's for a task started there. */
function agents(
  config: ReturnType<typeof parseAppConfig>,
  kinds: readonly AgentKind[],
  cwd: string,
  language: string | undefined,
): Record<string, Agent> {
  const shared = { maxRunsPerDay: config.agent.maxRunsPerDay };
  const cli = defaultCliCommand();
  return Object.fromEntries(
    kinds.map((kind) => [
      kind.id,
      createRunQueue(
        kind.create({
          cwd,
          cli,
          settings: config.agent.settings[kind.id] ?? {},
          ...(language === undefined ? {} : { language }),
        }),
        shared,
      ),
    ]),
  );
}

/**
 * Runs Varys until interrupted: the HTTPS server for the console and phones, person detection,
 * the wake word and spoken commands, routines with the coding agent, and speech output.
 */
export async function start(
  options: StartOptions,
  context: {
    paths: VarysPaths;
    output: Output;
    env: NodeJS.ProcessEnv;
    /** Resolves when Varys should stop; Ctrl+C or SIGTERM unless given. */
    stop?: Promise<void>;
  },
): Promise<number> {
  const { paths, output, env } = context;
  // Everything printed also goes to today's trace file, with what --verbose would add.
  const traceFile = createTraceFile({
    dir: paths.logs,
    onError: (problem) => output.out(`  ! Could not write the trace file: ${problem}`),
  });
  const print = (line: string) => {
    output.out(line);
    traceFile.write(line);
  };
  /** How many `!` lines were printed before Varys runs, for the banner's last word. */
  let problems = 0;
  const warn = (line: string) => {
    problems += 1;
    output.out(`  ! ${line}`);
  };
  // A failure nothing catches is written to the trace, and a failed promise doesn't stop Varys.
  const unguard = guardProcess({
    log: (line) => {
      output.out(`  ! ${line}`);
      traceFile.write(line);
    },
  });

  const raw = await readConfigFile(paths.config);
  const config = parseAppConfig(raw);
  const moved = await moveToGeneralFolder(paths);
  if (moved.length > 0)
    print(`Moved ${moved.join(", ")} into ${paths.agent}, where you can see them.`);
  await ensureAgentWorkspace(paths);
  for (const place of Object.keys(config.places)) {
    await mkdir(placeTasksFolder(paths, place), { recursive: true, mode: 0o700 });
  }
  await removeLeftoverFrames(paths.agent);

  traceFile.write(`\n==== Varys started ${new Date().toString()}`);
  print("Starting Varys…");
  const server = await startServer({
    home: paths.home,
    ...(options.port === undefined ? {} : { port: options.port }),
    places: config.places,
    savePlace: (place, role, device) => savePlaceChoice(paths.config, place, role, device),
    log: (line) => print(`  server: ${line}`),
    cameras: config.cameras,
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
  const bus = createEventBus({
    onHandlerError: (error, event) => warn(`handling ${event.type} failed: ${errorMessage(error)}`),
  });
  const listeners: DeviceListener[] = [];
  const status = noSenses();
  /** When Varys last heard the user and stayed quiet, and why, for the terminal view. */
  let stayedQuiet: { at: number; why: string } | undefined;
  // One owner for each device's speaker and microphone.
  const conductor = createConductor();
  conductor.onChange((deviceId, state) => app?.trace(`${app.nameOf(deviceId)} is ${state}`));

  const vision = parseVisionConfig((raw as { vision?: unknown }).vision ?? {});
  /** Lines about learning the user's face; the app is made later. */
  const faceTrace = (line: string) => {
    if (line.startsWith("learned your face:")) app?.log(line);
    else if (app === undefined) traceFile.write(`  ${line}`);
    else app.record(line);
  };
  // Tells the user from others on camera by face, once it has learned theirs.
  let faces: FacesInView | undefined;
  /** Why Varys can't tell faces apart, when it can't; for `varys learn face`. */
  let facesOff = `Telling faces apart is off: "vision.faces.enabled" is false in ${paths.config}.`;
  /** The face models are still downloading. */
  let facesLoading = false;
  /** Lessons that learn the user's voice and face on purpose; made once the app is. */
  let lessons: Lessons | undefined;
  if (vision.faces.enabled) {
    const file = join(paths.home, faceFileName);
    faces = createFacesInView(
      createYourFace({ file, samples: await loadFaceSamples(file), trace: faceTrace }),
    );
  }
  /** Fetches the face models after start, when they are missing; set once the detector runs. */
  let downloadFaces: (() => void) | undefined;
  /** Whether the cameras are checked for people. */
  let seesPeople = false;
  /** Told each person check on a camera, e.g. by a watch in progress. */
  const detectionListeners = new Set<(place: string, detection: PersonDetection) => void>();
  /** The everyday things in view in a place, e.g. a cat; undefined while cameras aren't checked. */
  let thingsInView: (place: string) => ThingInView[] | undefined = () => undefined;
  try {
    const load = (withFaces: boolean) =>
      loadPersonDetector(vision.detector, {
        home: paths.home,
        faces: withFaces,
        onFacesOff: (why) => {
          faces = undefined;
          facesOff = `Telling who is on camera is off: ${why}`;
          warn(facesOff);
        },
      });
    const facesInstalled =
      faces !== undefined &&
      (await Promise.all(faceModels.map((spec) => isVisionModelInstalled(spec, paths.home)))).every(
        Boolean,
      );
    let current = await load(facesInstalled);
    let detectorClosed = false;
    // The monitor keeps this one; behind it, a detector that also knows faces can take over.
    const detector: ClosablePersonDetector = {
      detect: (frame) => current.detect(frame),
      close: () => {
        detectorClosed = true;
        return current.close();
      },
    };
    if (faces !== undefined && !facesInstalled) {
      const size = faceModels.reduce((sum, spec) => sum + spec.bytes, 0);
      facesLoading = true;
      downloadFaces = () => {
        print(`  Downloading face recognition (${Math.round(size / 1e6)} MB) in the background…`);
        const say = (line: string) => (app === undefined ? print(`  ${line}`) : app.log(line));
        void (async () => {
          try {
            for (const spec of faceModels) await ensureModel(spec, { home: paths.home });
            if (detectorClosed) return;
            const next = await load(true);
            if (detectorClosed) {
              await next.close();
              return;
            }
            const old = current;
            current = next;
            void old.close();
            facesLoading = false;
            if (faces !== undefined)
              say("face recognition ready: Varys learns your face on camera");
          } catch (error) {
            faces = undefined;
            facesLoading = false;
            facesOff = `Telling who is on camera is off: ${errorMessage(error)} (varys setup tries again)`;
            say(facesOff);
          }
        })();
      };
    }
    const reported = new Set<string>();
    const settings = presenceSettings(vision.presence);
    /** Each camera's latest detection, for the verbose camera line. */
    const latest = new Map<string, PersonDetection>();
    const cameras = new Set<string>();
    // A light switched on in a dark room: someone is probably about to walk in.
    const lights = createLightWatcher({ publish: (event) => bus.publish(event) });
    // Everyday things, e.g. a cat or a car: an event when one comes into view or the last leaves.
    const things = createObjectTracker({
      threshold: vision.objects.threshold,
      goneAfterMs: vision.objects.goneAfterSeconds * 1000,
    });
    thingsInView = (place) => things.inView(place);
    // A place that switches to another camera sees another room: that isn't a light coming on,
    // and what is in view there was already there.
    const stopCameraMoves = server.places.onChange(() => {
      for (const place of server.places.ids()) {
        lights.forget(place);
        things.forget(place);
      }
    });
    const monitor = createPresenceMonitor({
      detector,
      frames: server.frames,
      publish: (event) => bus.publish(event),
      onDetection: (deviceId, detection) => {
        for (const listener of detectionListeners) listener(deviceId, detection);
        latest.set(deviceId, detection);
        faces?.saw(deviceId, detection.faces ?? [], Date.now());
        // The detector measured the picture's brightness while it had it decoded.
        if (detection.brightness !== undefined) lights.observe(deviceId, detection.brightness);
        const at = Date.now();
        const changes = things.observe(deviceId, detection.objects ?? [], at);
        // Only what something waits for, so a busy room doesn't flood the log and routines.
        const wanted = changes.length === 0 ? [] : (app?.waitingFor() ?? []);
        for (const change of changes) {
          const event = objectChangeEvent(change, deviceId, at);
          if (wanted.includes(event.name)) bus.publish(event);
        }
      },
      // A camera that is off or not connected fails every check; mention it once, if asked.
      onError: (deviceId, error) => {
        if (options.verbose && !reported.has(deviceId)) {
          reported.add(deviceId);
          print(`  camera ${deviceId}: ${errorMessage(error)}`);
        }
      },
      ...settings,
    });
    // With --verbose, show what each camera sends and what the detector makes of it.
    const cameraReport = setInterval(() => {
      if (!options.verbose) return;
      for (const deviceId of cameras) {
        const stats = server.frameStats(deviceId);
        if (stats === undefined) continue;
        const name = app?.nameOf(deviceId) ?? deviceId;
        const seen = faces?.brief(deviceId, Date.now());
        print(
          `  camera ${describeCamera(name, stats, latest.get(deviceId), { person: vision.detector.threshold, objects: vision.objects.threshold })}${seen === undefined ? "" : `, ${seen}`}`,
        );
      }
    }, 5000);
    cameraReport.unref();
    listeners.push({
      label: "presence",
      watch: (deviceId) => {
        monitor.watch(deviceId);
        cameras.add(deviceId);
        return () => {
          monitor.unwatch(deviceId);
          lights.forget(deviceId);
          reported.delete(deviceId);
          cameras.delete(deviceId);
          latest.delete(deviceId);
          things.forget(deviceId);
          faces?.forget(deviceId);
        };
      },
      close: () => {
        stopCameraMoves();
        clearInterval(cameraReport);
        monitor.close();
        void detector.close();
      },
    });
    seesPeople = true;
    status.sees.push("person detection on");
    if (faces !== undefined) {
      status.sees.push(
        faces.ready()
          ? "knows your face on camera"
          : "learns your face at a camera (`varys learn face` does it now)",
      );
    }
  } catch (error) {
    faces = undefined;
    facesOff = `Person detection is off: ${errorMessage(error)}`;
    warn(facesOff);
  }

  let app: App | undefined;
  /** Watches for the `watch` tool, once they can be made; a conversation can end them early. */
  let watcher: Observer | undefined;
  /** Whether the user can talk to Varys, so today's conversation is worth starting ahead. */
  let talks = false;
  downloadFaces?.();
  // Everyday sounds, such as a doorbell or a smoke alarm, heard on this computer.
  let sounds: SoundWatcher | undefined;
  /** Whether the sound detector has loaded, so what a microphone hears means something. */
  let soundsReady = () => false;
  if (config.sounds.enabled) {
    let tagger: SoundTagger | undefined;
    const watcher = createSoundWatcher({
      tagger: {
        tag: (samples) => tagger?.tag(samples) ?? [],
        get labels() {
          return tagger?.labels;
        },
      },
      publish: (event) => bus.publish(event),
      speaking: server.speaking,
      // "Tell me when the microwave beeps": any sound a wait or a routine names.
      wanted: () => app?.waitingFor() ?? [],
      ...(config.sounds.listen === undefined ? {} : { listen: config.sounds.listen }),
    });
    sounds = watcher;
    soundsReady = () => tagger !== undefined;
    listeners.push({
      label: "sounds",
      watch: (deviceId) => {
        const stop = server.microphones.onAudio(deviceId, (audio) => {
          if (tagger !== undefined) watcher.accept(deviceId, audio);
        });
        return () => {
          stop();
          watcher.forget(deviceId);
        };
      },
      close: () => {},
    });
    const listened = config.sounds.listen ?? soundKinds.map((kind) => kind.event);
    const named = listened.map((event) => soundKind(event)?.words.replace(/^an? /, "") ?? event);
    const soundWords =
      named.length > 3 ? `${named.slice(0, 3).join(", ")} and more` : named.join(", ");
    const hears = `hears ${soundWords}`;
    if (await isModelInstalled(paths.models, soundTaggerModel)) {
      try {
        tagger = await loadSoundTagger(paths.models);
        status.hears.push(`sounds: ${soundWords}`);
      } catch (error) {
        warn(`Sound events are off: ${errorMessage(error)}`);
      }
    } else {
      // A Varys set up before sounds existed: fetch the small model now rather than ask for setup.
      print(
        `  Downloading the sound detector (${Math.round(soundTaggerModel.size / 1e6)} MB) in the background…`,
      );
      void installModel(soundTaggerModel, { modelsDir: paths.models })
        .then(() => loadSoundTagger(paths.models))
        .then((loaded) => {
          tagger = loaded;
          const line = `sound detector ready: Varys ${hears}`;
          if (app === undefined) print(`  ${line}`);
          else app.log(line);
        })
        .catch((error: unknown) => {
          const line = `Sound events are off: ${errorMessage(error)} (varys setup tries again)`;
          if (app === undefined) warn(line);
          else app.log(line);
        });
    }
  }

  // The language the user speaks with Varys: answers and the live voice use it too.
  const language = spokenLanguage(raw)?.name;
  // The built-in agents and any the user added in config.json.
  const kinds = agentKinds(config.agent.custom);
  const agentMap = agents(config, kinds, paths.agent, language);
  const defaultAgent = agentMap[config.agent.default];
  // With `agent.default: "none"` Varys starts no agent: the user's own sessions use its tools.
  const ownAgent = config.agent.default === noAgentId ? undefined : config.agent.default;
  const ownShortLabel = ownAgent === undefined ? undefined : agentShortLabel(ownAgent, kinds);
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
  // Claude's side of conversations: Varys's own folder, and projects where a task starts.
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
    placeFolders: () =>
      Object.values(config.places).flatMap((place) =>
        place.folders === "all" ? [] : place.folders,
      ),
  });

  let textToSpeech: TextToSpeech | undefined;
  let answers: AnswerCapture | undefined;
  // Learns the user's voice, so a TV or a guest doesn't reach the agent.
  let yourVoice: YourVoice | undefined;
  /** Why Varys can't learn the user's voice, when it can't; for `varys learn voice`. */
  let voiceOff = "Varys can't hear you to learn your voice: its voice is off (see `varys doctor`).";
  // A tape of what was heard and what the live voice sent, so the tests can play it again.
  const tape = config.conversation.tapes
    ? createTapeRecorder({
        dir: join(paths.home, "tapes"),
        start: () => ({
          user: config.conversation.userName,
          quietSeconds: config.conversation.quietSeconds,
          voice: yourVoice === undefined ? "off" : yourVoice.ready() ? "known" : "learning",
        }),
        onError: (problem) => warn(`Could not record the tape: ${problem}`),
      })
    : undefined;
  try {
    const voiceConfig = parseVoiceConfig(withoutEmptyKey(raw), { env, modelsDir: paths.models });
    const key = findOpenAIKey(raw, env);
    if (key?.placeholder) {
      warn(placeholderWarning(key));
    } else if (key !== undefined) {
      print(`  OpenAI key: from ${describeKeySource(key.source)}`);
    }
    const voice = await chooseVoice(voiceConfig, {
      ...(key === undefined ? {} : { keySource: describeKeySource(key.source) }),
      keyIsPlaceholder: key?.placeholder === true,
      speechCacheDir: join(paths.home, "cache", "speech"),
      warn,
      log: (line) => (app === undefined ? print(`  ${line}`) : app.log(line)),
    });
    textToSpeech = voice.textToSpeech;
    status.speaks.push(...voice.status);
    try {
      const say = (line: string) => (app === undefined ? print(`  ${line}`) : app.log(line));
      const wakeWord = await createWakeWord(voiceConfig, {
        ...(options.verbose
          ? {
              onNearMiss: (near) => {
                const name = app?.nameOf(near.deviceId) ?? near.deviceId;
                const phrase = near.phrase === undefined ? "" : ` ${near.phrase}`;
                print(`  wake near-miss on ${name}${phrase}, score ${near.score.toFixed(2)}`);
              },
            }
          : {}),
      });
      if (tape !== undefined) wakeWord.onWake((wake) => tape.wake(wake.deviceId));
      const microphones = observeMicrophones(
        server.microphones,
        createMicDiagnostics({
          verbose: options.verbose,
          log: (line) => print(`  ${line}`),
          warn: say,
          nameOf: (deviceId) => app?.nameOf(deviceId) ?? deviceId,
        }),
      );
      if (voice.speechToText !== undefined) {
        answers = await createAnswerCapture(voiceConfig, {
          audioSource: microphones,
          speechToText: voice.speechToText,
          speaking: server.speaking,
          log: (line) => (app === undefined ? print(`  ${line}`) : app.log(line)),
        });
      }
      // The live voice hears the user; without an OpenAI key, speech-to-text does instead.
      // Either way the words are routed the same way and Claude answers itself.
      let conversation: LiveVoiceParts["conversation"] | undefined;
      if (voice.liveVoice) {
        try {
          conversation = createLiveConversation(voiceConfig, {
            onError: (text) => print(`  live voice: ${text}`),
            ...(tape === undefined ? {} : { connect: tape.live(connectWebSocket) }),
          });
          status.hears.push(
            '"Hey Varys" opens a conversation: the live voice listens, Claude answers',
          );
        } catch (error) {
          warn(`The live voice is off: ${errorMessage(error)}`);
        }
      }
      if (conversation === undefined && answers !== undefined) {
        const listen = answers.listen;
        conversation = createLocalVoice({
          listen: (deviceId, timeoutMs, signal) => listen(deviceId, timeoutMs, signal),
          conductor,
          onError: (text) => print(`  local voice: ${text}`),
        });
        status.hears.push(
          ownAgent === undefined
            ? '"Hey Varys" passes what you say to your open session, without the live voice'
            : `"Hey Varys" opens a conversation with ${agentLabel(ownAgent, kinds)}, without the live voice`,
        );
      }
      // Each device gets its own speech detector, to hear close speech without the wake word.
      let ears: ((deviceId: string) => Ears) | undefined;
      if (conversation !== undefined && config.conversation.attention) {
        try {
          const detectors = await loadSpeechDetectors(
            voiceConfig.modelsDir,
            voiceConfig.settings.commandCapture,
          );
          ears = () => createEars(detectors());
        } catch (error) {
          traceFile.write(
            `  speech detector unavailable, attention goes by loudness: ${errorMessage(error)}`,
          );
          ears = () => createEars();
        }
        if (tape !== undefined) ears = tape.ears(ears);
        status.hears.push("clear speech gets attention without the wake word");
      }
      if (ears === undefined) {
        voiceOff = config.conversation.attention
          ? "Varys can't hear you to learn your voice: conversations are off (see `varys doctor`)."
          : `Varys learns your voice only with "conversation.attention" on in ${paths.config}.`;
      } else if (!config.conversation.onlyYourVoice) {
        voiceOff = `Telling your voice from others is off: "conversation.onlyYourVoice" is false in ${paths.config}.`;
      }
      if (ears !== undefined && config.conversation.onlyYourVoice) {
        yourVoice = await openYourVoice({
          file: join(paths.home, voiceFileName),
          modelsDir: voiceConfig.modelsDir,
          trace: (line) => {
            // Once the voice is learned, the log says so; the rest is for the trace.
            if (line.startsWith("learned your voice:")) app?.log(line);
            else if (app === undefined) traceFile.write(`  ${line}`);
            else app.record(line);
          },
        });
        status.hears.push(
          yourVoice.ready()
            ? "only your voice gets attention"
            : `learning your voice (${yourVoice.samples()} of 3 so far; \`varys learn voice\` finishes it)`,
        );
      }
      const speechToText = voice.speechToText;
      if (conversation === undefined) {
        warn("Conversations are off: they need an OpenAI key or local speech-to-text.");
      } else {
        talks = true;
        listeners.push(
          createLiveVoice({
            microphones,
            speakers: server.speakers,
            speaking: server.speaking,
            conductor,
            wakeWord,
            conversation,
            profile: () => ({
              userName: config.conversation.userName,
              ...(config.conversation.tone === undefined ? {} : { tone: config.conversation.tone }),
              ...(ownAgent === undefined ? {} : { agentLabel: agentLabel(ownAgent, kinds) }),
              ...(ownShortLabel === undefined ? {} : { agentShortLabel: ownShortLabel }),
              digest: app?.recent.digest() ?? "",
              ...(language === undefined ? {} : { language }),
            }),
            route: tape === undefined ? tasks.route : tape.route(tasks.route),
            startSpeech: (deviceId, options) =>
              app?.startSpeech(deviceId, options) ?? unheardSpeech(),
            stopSpeaking: (deviceId) => app?.stopSpeaking(deviceId),
            saying: (deviceId) => app?.sayingOn(deviceId) ?? "",
            saidAt: (deviceId) => app?.saidOn(deviceId),
            watching: {
              active: () => watcher?.active() === true,
              end: (reason) => watcher?.end(reason) ?? 0,
            },
            // Starts Claude while the user is still talking, so the first answer is quick.
            onOpen: () => tasks.warm(),
            onUnsaid: (answer) => tasks.unsaid(answer),
            onClose: () => {
              app?.switchboard.conversationEnded();
              tasks.ended();
              // What the conversation taught Claude goes into the profile, quietly.
              void tasks.delegate()?.remember();
            },
            onStartFresh: () => void app?.control.reset(),
            log: (line, detail) => (app === undefined ? print(line) : app.log(line, detail)),
            nameOf: (deviceId) => app?.nameOf(deviceId) ?? deviceId,
            showTranscripts: options.verbose,
            trace: (line) => app?.record(line),
            quietMs: config.conversation.quietSeconds * 1000,
            ...(ears === undefined ? {} : { ears }),
            ...(yourVoice === undefined
              ? {}
              : { voice: tape === undefined ? yourVoice : tape.voice(yourVoice) }),
            onUserSpoke: (deviceId, startedAt) => {
              const note = faces?.userSpoke(deviceId, startedAt, Date.now());
              if (note !== undefined) faceTrace(note);
            },
            onHeard: (deviceId, utterance) => lessons?.heard(deviceId, utterance),
            stayedQuiet: (_deviceId, why) => {
              stayedQuiet = { at: Date.now(), why };
            },
            ...(speechToText === undefined
              ? {}
              : {
                  transcribe:
                    tape === undefined
                      ? (audio) => speechToText.transcribe(audio)
                      : tape.transcribe((audio) => speechToText.transcribe(audio)),
                }),
            chime: wakeChime(),
            closingTone: closingTone(),
            ...(config.conversation.statusSounds
              ? { heardTone: heardTone(), workingTone: workingTone() }
              : {}),
          }),
        );
        // Someone switching on the light will likely talk soon; start Claude now.
        bus.subscribe("custom", (event) => {
          if (event.name === "lights_on") tasks.warm();
        });
      }
    } catch (error) {
      warn(`Spoken commands are off: ${errorMessage(error)}`);
    }
  } catch (error) {
    warn(`Voice is off: ${errorMessage(error)}`);
  }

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
    ...server.cameras,
  ];
  // Listeners follow places: each hears its microphone, looks through its camera and speaks
  // through its speaker, whichever devices those are right now.
  const listPlaces = async (): Promise<Device[]> =>
    server.places.list().map(({ id, name }) => ({ id, name }));

  app = createApp({
    conductor,
    processAlive,
    onReset: () => tasks.reset(),
    onLetGo: () => tasks.letGo(),
    paths,
    config,
    bus,
    sensors: { frames: server.frames, speakers: server.speakers, microphones: server.microphones },
    listDevices: listPlaces,
    places: server.places,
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
    ...(sounds === undefined ? {} : { sounds }),
    attachFrame: async (deviceId) => {
      const { frame, release } = await attachFrame(vision.look, {
        frames: server.frames,
        deviceId,
        workDir: paths.agent,
      });
      return { path: frame.path, release };
    },
    log: print,
    showTranscripts: options.verbose,
    traceRoutines: options.verbose,
    traceFile: (text) => traceFile.write(text),
    ...(textToSpeech === undefined ? {} : { textToSpeech }),
    ...(answers === undefined ? {} : { listenForAnswer: answers.listen }),
  });
  const learner = app;
  const ending = closingTone();
  const teach = createLessons({
    voice: () => yourVoice ?? { off: voiceOff },
    faces: () => (faces === undefined ? { off: facesOff } : { faces, loading: facesLoading }),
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
      boxes: (deviceId, at) => faces?.boxes(deviceId, at) ?? [],
      ready: () => faces?.ready() ?? false,
    },
  });
  // The live picture of the moment, fused from every sense, for the `now` tool.
  const moment = createMoment({
    bus,
    places: server.places,
    sensorStatus: (deviceId) => server.sensorStatus(deviceId),
    conductor,
    seesPeople: () => seesPeople,
    things: (place) => thingsInView(place),
    faces: {
      describe: (deviceId, at) => faces?.describe(deviceId, at),
      ready: () => faces?.ready() ?? false,
    },
    ...(heard === undefined
      ? {}
      : {
          hearing: (place: string) => (soundsReady() ? heard.hearing(place) : undefined),
          heardAs: (name: string) => heard.heardAs(name),
        }),
    speaking: (place) => server.speaking.isSpeaking(place),
  });
  // Watching for a while and reporting back, for the `watch` tool.
  const observer = createObserver({
    places: server.places,
    frames: server.frames,
    sensorStatus: (deviceId) => server.sensorStatus(deviceId),
    detections: (listener) => {
      detectionListeners.add(listener);
      return () => detectionListeners.delete(listener);
    },
    faces: {
      boxes: (deviceId, at) => faces?.boxes(deviceId, at) ?? [],
      ready: () => faces?.ready() ?? false,
    },
    ...(heard === undefined
      ? {}
      : { hearing: (place: string) => (soundsReady() ? heard.hearing(place) : undefined) }),
    sensed: (since, place) => moment.sensed(since, place),
  });
  watcher = observer;
  server.setLive(() => view.live());
  server.setEye(() => view.eye());
  const control = await startControlServer(
    {
      ...app.control,
      view: () => view.snapshot(),
      now: async (place) =>
        [moment.describe(place), waitingLine(await app.control.watches())]
          .filter((part) => part !== "")
          .join("\n"),
      observe: async (request, signal) => {
        const result = await observer.observe(request, signal);
        app?.log(
          `watched ${request.place ?? "the camera"} for ${request.seconds} s, ${result.frames.length} key frames`,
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
      openChat: async (request) => {
        const opened = await openNewChat(request, paths.agent);
        app?.log(
          opened.ok
            ? `Claude opened a new chat ${opened.where === "app" ? "in the Claude app" : "in a terminal"} for: "${request}"`
            : `couldn't open a new chat for Claude: ${opened.detail}`,
        );
        return openedChatNote(opened);
      },
      learn: (request, onUpdate, signal) =>
        teach.give(
          {
            what: request.what,
            ...(request.place === undefined ? {} : { place: request.place }),
            ...(request.say === undefined ? {} : { say: request.say }),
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
  // Starts Claude in today's conversation now, so even the first request after a start is
  // answered by an agent that is already running and knows the day so far.
  if (talks) tasks.warm();

  const accessible = await hasAccessibility();
  print("");
  for (const line of startBanner({
    senses: status,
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

  await (context.stop ??
    new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    }));
  print("Stopping Varys…");
  view.close();
  moment.close();
  await app.stop();
  tape?.close();
  await control.close();
  await server.close();
  unguard();
  return 0;
}
