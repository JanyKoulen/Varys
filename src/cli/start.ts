import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createClaudeCodeAgent } from "../agents/claude-code.js";
import { createCodexAgent } from "../agents/codex.js";
import { createRunQueue } from "../agents/run-queue.js";
import { createEventBus } from "../core/event-bus.js";
import { placeTasksFolder, type VarysPaths } from "../core/paths.js";
import type { Agent, TextToSpeech } from "../core/providers.js";
import { addFastModel } from "../routines/fast-model.js";
import { profileFileName, readProfile } from "../routines/profile.js";
import { conversationPrompt } from "../routines/prompt.js";
import { createDelegate, type VoiceDelegate } from "../routines/runner.js";
import { ensureAgentWorkspace } from "../routines/workspace.js";
import { COMPUTER_DEVICE_ID } from "../sensors/protocol.js";
import { startServer } from "../server/index.js";
import { useByVoice } from "../server/places.js";
import {
  attachFrame,
  createLightWatcher,
  createPresenceMonitor,
  loadPersonDetector,
  parseVisionConfig,
  presenceSettings,
  removeLeftoverFrames,
} from "../vision/index.js";
import { type AnswerCapture, createAnswerCapture } from "../voice/answer-capture.js";
import { wakeChime } from "../voice/chime.js";
import {
  createCommandCapture,
  createLiveConversation,
  createWakeWord,
  parseVoiceConfig,
} from "../voice/index.js";
import { createMicDiagnostics, observeMicrophones } from "../voice/mic-diagnostics.js";
import { unheardSpeech } from "../voice/speech.js";
import { agentLabel, loginAdvice } from "./agent-messages.js";
import { createAgentVoice } from "./agent-voice.js";
import { type App, createApp, type Device, type DeviceListener } from "./app.js";
import { describeCamera } from "./camera-stats.js";
import type { Output } from "./commands.js";
import { createConductor } from "./conductor.js";
import { parseAppConfig, readConfigFile, savePlaceChoice, switchLiveToAgent } from "./config.js";
import { startControlServer } from "./control-server.js";
import { defaultCliCommand } from "./doctor.js";
import { claudeApproveCommand } from "./hooks.js";
import { createLiveVoice } from "./live-voice.js";
import { agentsNeedingLogin, markStepDone, recordLogin, stepDone } from "./login-state.js";
import {
  describeKeySource,
  findOpenAIKey,
  placeholderWarning,
  withoutEmptyKey,
} from "./openai-key.js";
import { spokenRequest } from "./switchboard.js";
import { createTraceFile } from "./trace-file.js";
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
    throw new Error("--port must be a number between 1 and 65535");
  }
  return { ...(port === undefined ? {} : { port }), verbose: values.verbose };
}

const fastWalkIn = "walk-in-haiku";
const agentVoice = "agent-voice";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function agents(
  config: ReturnType<typeof parseAppConfig>,
  paths: VarysPaths,
): Record<string, Agent> {
  const shared = { maxRunsPerDay: config.agent.maxRunsPerDay };
  const claude = config.agent.claudeCode;
  const codex = config.agent.codex;
  return {
    "claude-code": createRunQueue(
      createClaudeCodeAgent({
        cwd: paths.agent,
        approveCommand: claudeApproveCommand(defaultCliCommand()),
        ...(claude.model === undefined ? {} : { model: claude.model }),
        ...(claude.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: claude.maxBudgetUsd }),
      }),
      shared,
    ),
    codex: createRunQueue(
      createCodexAgent({
        cwd: paths.agent,
        ...(codex.model === undefined ? {} : { model: codex.model }),
      }),
      shared,
    ),
  };
}

/**
 * Runs Varys until interrupted: the HTTPS server for the console and phones, person detection,
 * the wake word and spoken commands, routines with the coding agent, and speech output.
 */
export async function start(
  options: StartOptions,
  context: { paths: VarysPaths; output: Output; env: NodeJS.ProcessEnv },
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
  const warn = (line: string) => output.out(`  ! ${line}`);

  // Once: a GPT-Live conversation becomes one the agent answers itself. A user who sets
  // "live" again afterwards keeps it.
  if (!(await stepDone(paths.state, agentVoice))) {
    try {
      if (await switchLiveToAgent(paths.config)) {
        print(
          '  conversation.mode is now "agent": Claude Code answers you itself, in one voice. Set it back to "live" for GPT-Live.',
        );
      }
      await markStepDone(paths.state, agentVoice);
    } catch (error) {
      output.out(`  ! Could not update config.json: ${message(error)}`);
    }
  }
  const raw = await readConfigFile(paths.config);
  const config = parseAppConfig(raw);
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
  });
  const bus = createEventBus({
    onHandlerError: (error, event) => warn(`handling ${event.type} failed: ${message(error)}`),
  });
  const listeners: DeviceListener[] = [];
  const status: string[] = [];
  // One owner for each device's speaker and microphone.
  const conductor = createConductor();
  conductor.onChange((deviceId, state) => app?.trace(`${app.nameOf(deviceId)} is ${state}`));

  const vision = parseVisionConfig((raw as { vision?: unknown }).vision ?? {});
  try {
    const detector = await loadPersonDetector(vision.detector, { home: paths.home });
    const reported = new Set<string>();
    const settings = presenceSettings(vision.presence);
    const scores = new Map<string, number>();
    const cameras = new Set<string>();
    // A light switched on in a dark room: someone is probably about to walk in.
    const lights = createLightWatcher({ publish: (event) => bus.publish(event) });
    // A place that switches to another camera sees another room: that isn't a light coming on.
    const stopCameraMoves = server.places.onChange(() => {
      for (const place of server.places.ids()) lights.forget(place);
    });
    const monitor = createPresenceMonitor({
      detector,
      frames: server.frames,
      publish: (event) => bus.publish(event),
      onFrame: (deviceId, frame) => lights.check(deviceId, frame),
      onDetection: (deviceId, detection) => scores.set(deviceId, detection.score),
      // A camera that is off or not connected fails every check; mention it once, if asked.
      onError: (deviceId, error) => {
        if (options.verbose && !reported.has(deviceId)) {
          reported.add(deviceId);
          print(`  camera ${deviceId}: ${message(error)}`);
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
        print(
          `  camera ${describeCamera(name, stats, scores.get(deviceId), vision.detector.threshold)}`,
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
          scores.delete(deviceId);
        };
      },
      close: () => {
        stopCameraMoves();
        clearInterval(cameraReport);
        monitor.close();
        void detector.close();
      },
    });
    status.push("person detection on");
  } catch (error) {
    warn(`Person detection is off: ${message(error)}`);
  }

  const agentMap = agents(config, paths);
  const defaultAgent = agentMap[config.agent.default];
  let app: App | undefined;
  let delegate: VoiceDelegate | undefined;
  const agentAnswers = config.conversation.mode === "agent";
  const voiceDelegate = () => {
    if (app === undefined || defaultAgent === undefined) return undefined;
    const recent = app.recent;
    delegate ??= createDelegate({
      agent: defaultAgent,
      tools: config.agent.conversationTools,
      // When the agent answers itself, Varys says the answer and records it then.
      recent: agentAnswers ? { ...recent, recordSpoken: () => {} } : recent,
      ...(agentAnswers ? { prompt: conversationPrompt } : {}),
      profile: () => readProfile(join(paths.memory, profileFileName)),
      trace: (line: string) => app?.trace(line),
      record: (text: string) => app?.record(text),
      onReply: (reply) => app?.ran(config.agent.default, reply, "voice request done"),
    });
    return delegate;
  };
  const voiceTask = async (task: string, onText?: (text: string) => void) => {
    // "Use the phone camera" is Varys's own business, without a run of the agent.
    const used = await useByVoice(server.places, task);
    if (used !== undefined) return used;
    // Words for another agent go straight to it, without a run of this one.
    const routed = await app?.switchboard.route(task);
    if (routed !== undefined) return routed;
    const agent = voiceDelegate();
    if (agent === undefined || app === undefined) return "Varys is still starting.";
    return app.task(spokenRequest(task), () => agent(task, onText));
  };

  let textToSpeech: TextToSpeech | undefined;
  let answers: AnswerCapture | undefined;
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
      liveConversation: config.conversation.mode === "live",
      warn,
      log: (line) => (app === undefined ? print(`  ${line}`) : app.log(line)),
    });
    textToSpeech = voice.textToSpeech;
    status.push(...voice.status);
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
      const microphones = observeMicrophones(
        server.microphones,
        createMicDiagnostics({
          verbose: options.verbose,
          log: (line) => print(`  ${line}`),
          warn: say,
          nameOf: (deviceId) => app?.nameOf(deviceId) ?? deviceId,
        }),
      );
      const onListening = (deviceId: string) => {
        say(`heard Hey Varys on ${app?.nameOf(deviceId) ?? deviceId}, listening…`);
      };
      if (voice.speechToText !== undefined) {
        answers = await createAnswerCapture(voiceConfig, {
          audioSource: microphones,
          speechToText: voice.speechToText,
          speaking: server.speaking,
          log: (line) => (app === undefined ? print(`  ${line}`) : app.log(line)),
        });
      }
      let live = false;
      if (agentAnswers && answers !== undefined) {
        listeners.push(
          createAgentVoice({
            microphones,
            speakers: server.speakers,
            speaking: server.speaking,
            conductor,
            wakeWord,
            listen: answers.listen,
            startSpeech: (deviceId) => app?.startSpeech(deviceId) ?? unheardSpeech(),
            delegate: voiceTask,
            onOpen: () => voiceDelegate()?.warm(),
            onClose: () => {
              app?.switchboard.conversationEnded();
              // What the conversation taught the agent goes into the profile, quietly.
              void voiceDelegate()?.remember();
            },
            onStartFresh: () => void app?.control.reset(),
            log: (line, detail) => (app === undefined ? print(line) : app.log(line, detail)),
            trace: (line) => app?.record(line),
            nameOf: (deviceId) => app?.nameOf(deviceId) ?? deviceId,
            showTranscripts: options.verbose,
            idleMs: config.conversation.idleSeconds * 1000,
            chime: wakeChime(),
          }),
        );
        status.push(`"Hey Varys" opens a conversation with ${agentLabel(config.agent.default)}`);
        live = true;
      } else if (agentAnswers) {
        warn("Conversations are off without speech-to-text; using spoken commands instead.");
      }
      if (config.conversation.mode === "live" && voice.openaiUsable) {
        try {
          const conversation = createLiveConversation(voiceConfig, {
            onError: (text) => print(`  live conversation: ${text}`),
          });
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
                ...(config.conversation.tone === undefined
                  ? {}
                  : { tone: config.conversation.tone }),
                digest: app?.recent.digest() ?? "",
              }),
              delegate: voiceTask,
              // Starts the agent while the user is still talking, so the first hand-off is quick.
              onOpen: () => voiceDelegate()?.warm(),
              onClose: () => {
                app?.switchboard.conversationEnded();
                // What the conversation taught the agent goes into the profile, quietly.
                void voiceDelegate()?.remember();
              },
              onStartFresh: () => void app?.control.reset(),
              log: (line, detail) => (app === undefined ? print(line) : app.log(line, detail)),
              nameOf: (deviceId) => app?.nameOf(deviceId) ?? deviceId,
              showTranscripts: options.verbose,
              trace: (line) => app?.record(line),
              idleMs: config.conversation.idleSeconds * 1000,
              chime: wakeChime(),
            }),
          );
          status.push('"Hey Varys" opens a live conversation');
          live = true;
        } catch (error) {
          warn(`Live conversation is off, using spoken commands instead: ${message(error)}`);
        }
      } else if (config.conversation.mode === "live") {
        warn(
          "Live conversation is off without a working OpenAI key; using spoken commands instead.",
        );
      }
      if (live) {
        // Someone switching on the light will likely talk soon; start the agent now.
        bus.subscribe("custom", (event) => {
          if (event.name === "lights_on") voiceDelegate()?.warm();
        });
      }
      if (!live && voice.speechToText !== undefined) {
        const commands = await createCommandCapture(voiceConfig, {
          audioSource: microphones,
          wakeWord,
          speechToText: voice.speechToText,
          speaking: server.speaking,
          publish: (event) => bus.publish(event),
          onListening,
          onError: (error, deviceId) =>
            print(`  could not understand ${deviceId}: ${message(error)}`),
        });
        listeners.push({
          label: "wake word",
          watch: (id) => commands.listen(id),
          close: () => commands.close(),
        });
        status.push(`"Hey Varys" on (${voice.transcription ?? "transcription"})`);
      }
    } catch (error) {
      warn(`Spoken commands are off: ${message(error)}`);
    }
  } catch (error) {
    warn(`Voice is off: ${message(error)}`);
  }

  const agentModel =
    config.agent.default === "codex" ? config.agent.codex.model : config.agent.claudeCode.model;
  traceFile.write(
    `  agent: ${config.agent.default}, model ${agentModel ?? "its default"}, folder ${paths.agent}`,
  );
  const availability = await defaultAgent?.available();
  const needsLogin = await agentsNeedingLogin(paths.state);
  if (availability?.ok && needsLogin[config.agent.default] !== undefined) {
    warn(`${loginAdvice(config.agent.default)} (its last run failed to log in).`);
  } else if (availability?.ok) {
    status.push(`${agentLabel(config.agent.default)} ready`);
  } else {
    warn(`${agentLabel(config.agent.default)}: ${availability?.reason ?? "not configured"}`);
  }

  // The console on this computer streams as its own device, which is never in the paired list.
  const physicalDevices = (): Device[] => [
    { id: COMPUTER_DEVICE_ID, name: "This computer" },
    ...server.devices.list().map(({ id, name }) => ({ id, name })),
  ];
  // Listeners follow places: each hears its microphone, looks through its camera and speaks
  // through its speaker, whichever devices those are right now.
  const listPlaces = async (): Promise<Device[]> =>
    server.places.list().map(({ id, name }) => ({ id, name }));

  app = createApp({
    conductor,
    onReset: async () => {
      await delegate?.reset();
    },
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
        print(`  could not save the login state: ${message(error)}`),
      );
    },
    listeners,
    agents: agentMap,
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
  const control = await startControlServer(
    {
      ...app.control,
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

  print("");
  print("Varys is running.");
  print(`  Console: ${server.consoleUrl}  (open it on this computer)`);
  for (const url of server.sensorUrls) {
    print(`  Phones:  ${url}  (pair a phone from the console)`);
  }
  print(`  Status:  ${status.join(", ") || "nothing is enabled"}`);
  print(`  Folder:  ${paths.home}`);
  print(`  Trace:   ${traceFile.path}  (varys trace prints the last conversation)`);
  print("Press Ctrl+C to stop.");
  print("");

  // Once: walk-in files copied before the starter used Haiku get it too. A user who removes
  // the line afterwards keeps it removed.
  if (config.agent.default === "claude-code" && !(await stepDone(paths.state, fastWalkIn))) {
    try {
      if (await addFastModel(join(paths.routines, "walk-in.md"))) {
        print("  routines/walk-in.md now uses model: haiku, so the walk-in answers sooner.");
      }
      await markStepDone(paths.state, fastWalkIn);
    } catch (error) {
      warn(`Could not update routines/walk-in.md: ${message(error)}`);
    }
  }

  await app.start();

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  print("Stopping Varys…");
  await app.stop();
  await control.close();
  await server.close();
  return 0;
}
