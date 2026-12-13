import { join } from "node:path";
import type { Conductor } from "../conversation/conductor.js";
import type { ConversationTasks } from "../conversation/conversation-tasks.js";
import { createLiveVoice } from "../conversation/live-voice.js";
import type { LiveVoiceParts } from "../conversation/live-voice-parts.js";
import { createLocalVoice } from "../conversation/local-voice.js";
import type { EventBus } from "../core/event-bus.js";
import type { VarysPaths } from "../core/paths.js";
import type { DeviceListener, TextToSpeech } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { createTapeRecorder, type TapeRecorder } from "../recording/tape-recorder.js";
import type { Lessons } from "../senses/lessons.js";
import type { Observer } from "../senses/observation.js";
import type { RunningServer } from "../server/start.js";
import type { AppConfig } from "../setup/config.js";
import { checkOpenAIKey } from "../setup/key-check.js";
import {
  describeServiceKeySource,
  isPlaceholderKey,
  placeholderWarning,
  readServiceKey,
  withoutEmptyKey,
} from "../setup/service-key.js";
import { type AnswerCapture, createAnswerCapture } from "../voice/answer-capture.js";
import { closingTone, heardTone, wakeChime, workingTone } from "../voice/chime.js";
import { parseVoiceConfig } from "../voice/config.js";
import { createEars, type Ears } from "../voice/hearing.js";
import { createLiveConversation } from "../voice/live-conversation/index.js";
import { connectWebSocket } from "../voice/live-conversation/openai.js";
import { createMicDiagnostics, observeMicrophones } from "../voice/mic-diagnostics.js";
import { openaiKey } from "../voice/openai-http.js";
import { unheardSpeech } from "../voice/speech.js";
import { loadSpeechDetectors } from "../voice/speech-detector.js";
import { createWakeWord } from "../voice/wake-word.js";
import {
  openYourVoice,
  readyVoiceSamples,
  voiceFileName,
  type YourVoice,
} from "../voice/your-voice.js";
import type { App } from "./app.js";
import { withLiveVoiceFallback } from "./live-voice-fallback.js";
import { startNearbyWords } from "./nearby.js";
import type { Sight } from "./sight.js";
import { startTurnModel } from "./turn-model.js";
import { createVoiceDown } from "./voice-down.js";
import { chooseVoice } from "./voice-setup.js";

// Varys's voice, as `varys start` sets it up: how it speaks, the wake word, the live voice (or
// local speech-to-text without an OpenAI key), close speech heard without the wake word, the
// user's own voice, and a tape of it all when tapes are on.

export interface VoiceParts {
  /** config.json as read: the voice settings and the OpenAI key. */
  raw: unknown;
  env: NodeJS.ProcessEnv;
  paths: Pick<VarysPaths, "home" | "models" | "config">;
  conversation: AppConfig["conversation"];
  verbose: boolean;
  server: Pick<RunningServer, "microphones" | "speakers" | "speaking"> & {
    places?: Pick<RunningServer["places"], "userHeard">;
  };
  conductor: Conductor;
  bus: Pick<EventBus, "subscribe">;
  tasks: Pick<ConversationTasks, "route" | "warm" | "unsaid" | "delegate">;
  /** The agent Varys starts, as the live voice names it; undefined when it starts none. */
  agent: { label: string; shortLabel: string | undefined } | undefined;
  /** The language the user speaks with Varys. */
  language: string | undefined;
  /** Sight, once it has started. */
  sight: () => Pick<Sight, "userSpoke"> | undefined;
  /** The running app, once it is made. */
  app: () => App | undefined;
  /** Watches for the `watch` tool, once they are made; a conversation can end them early. */
  watcher: () => Observer | undefined;
  /** Lessons that learn the user's voice and face on purpose, once they are made. */
  lessons: () => Lessons | undefined;
  /** Varys heard the user and stayed quiet, for the terminal view. */
  onStayedQuiet: (why: string) => void;
  print: (line: string) => void;
  warn: (line: string) => void;
  /** Writes a line to the trace file. */
  trace: (line: string) => void;
  /** Whether Varys did something for the user since then that shows by itself. */
  actedSince?: (since: number) => boolean;
}

/** What needs downloaded models or OpenAI's answer; the real ones unless given, for tests. */
export interface VoiceDependencies {
  chooseVoice?: typeof chooseVoice;
  createWakeWord?: typeof createWakeWord;
  loadSpeechDetectors?: typeof loadSpeechDetectors;
}

export interface Voice {
  textToSpeech: TextToSpeech | undefined;
  /** Hears the answer to an agent's spoken question; needs speech-to-text. */
  answers: AnswerCapture | undefined;
  /** The user's own voice, when Varys tells it from others. */
  yourVoice: YourVoice | undefined;
  /** Why Varys can't learn the user's voice, when it can't; for `varys learn voice`. */
  voiceOff: string;
  /** The tape being recorded, when tapes are on. */
  tape: TapeRecorder | undefined;
  /** The live voice on each place's microphone and speaker; undefined when the user can't talk. */
  listener: DeviceListener | undefined;
  /** What Varys says and hears with, for the start banner's status lines. */
  speaks: string[];
  hears: string[];
  /** What is wrong with the voice the user picked, to say once after a conversation. */
  problem?: string;
}

/** The start banner's line on the live voice, naming the agent that answers, e.g. "Codex". */
export function liveVoiceLine(agent: VoiceParts["agent"]): string {
  const answerer = agent?.shortLabel ?? agent?.label ?? "your open session";
  return `"Hey Varys" opens a conversation: the live voice listens, ${answerer} answers`;
}

export async function startVoice(
  parts: VoiceParts,
  dependencies: VoiceDependencies = {},
): Promise<Voice> {
  const { print, warn, conductor } = parts;
  const choose = dependencies.chooseVoice ?? chooseVoice;
  const wakeWordFor = dependencies.createWakeWord ?? createWakeWord;
  const speechDetectors = dependencies.loadSpeechDetectors ?? loadSpeechDetectors;
  const speaks: string[] = [];
  const hears: string[] = [];
  /** Where a voice line goes: the log once the app is made, printed before. */
  const say = (line: string) => {
    const app = parts.app();
    if (app === undefined) print(`  ${line}`);
    else app.log(line);
  };
  let listener: DeviceListener | undefined;
  let textToSpeech: TextToSpeech | undefined;
  let problem: string | undefined;
  let answers: AnswerCapture | undefined;
  // Learns the user's voice, so a TV or a guest doesn't reach the agent.
  let yourVoice: YourVoice | undefined;
  /** Why Varys can't learn the user's voice, when it can't; for `varys learn voice`. */
  let voiceOff = "Varys can't hear you to learn your voice: its voice is off (see `varys doctor`).";
  // A tape of what was heard and what the live voice sent, so the tests can play it again.
  const tape = parts.conversation.tapes
    ? createTapeRecorder({
        dir: join(parts.paths.home, "tapes"),
        start: () => ({
          user: parts.conversation.userName,
          quietSeconds: parts.conversation.quietSeconds,
          voice: yourVoice === undefined ? "off" : yourVoice.ready() ? "known" : "learning",
        }),
        onError: (problem) => warn(`Could not record the tape: ${problem}`),
      })
    : undefined;
  try {
    const voiceConfig = parseVoiceConfig(withoutEmptyKey(parts.raw, openaiKey.service), {
      env: parts.env,
      modelsDir: parts.paths.models,
    });
    const key = readServiceKey(parts.raw, openaiKey, parts.env);
    const keyIsPlaceholder = key !== undefined && isPlaceholderKey(key.value);
    const keySource =
      key === undefined ? undefined : describeServiceKeySource(openaiKey, key.source);
    if (key !== undefined && keyIsPlaceholder) {
      warn(placeholderWarning(openaiKey, key.source));
    } else if (keySource !== undefined) {
      print(`  OpenAI key: from ${keySource}`);
    }
    const voice = await choose(voiceConfig, {
      keySource,
      keyIsPlaceholder,
      speechCacheDir: join(parts.paths.home, "cache", "speech"),
      warn,
      log: say,
    });
    textToSpeech = voice.textToSpeech;
    problem = voice.problem;
    speaks.push(...voice.status);
    try {
      const wakeWord = await wakeWordFor(voiceConfig, {
        ...(parts.verbose
          ? {
              onNearMiss: (near) => {
                const name = parts.app()?.nameOf(near.deviceId) ?? near.deviceId;
                const phrase = near.phrase === undefined ? "" : ` ${near.phrase}`;
                print(`  wake near-miss on ${name}${phrase}, score ${near.score.toFixed(2)}`);
              },
            }
          : {}),
      });
      if (tape !== undefined) wakeWord.onWake((wake) => tape.wake(wake.deviceId));
      const microphones = observeMicrophones(
        parts.server.microphones,
        createMicDiagnostics({
          verbose: parts.verbose,
          log: (line) => print(`  ${line}`),
          warn: say,
          nameOf: (deviceId) => parts.app()?.nameOf(deviceId) ?? deviceId,
        }),
      );
      if (voice.speechToText !== undefined) {
        answers = await createAnswerCapture(
          voiceConfig,
          {
            audioSource: microphones,
            speechToText: voice.speechToText,
            speaking: parts.server.speaking,
            log: say,
          },
          speechDetectors,
        );
      }
      // The live voice hears the user; without an OpenAI key, speech-to-text does instead.
      // Either way the words are routed the same way and the agent answers itself.
      let conversation: LiveVoiceParts["conversation"] | undefined;
      let voiceDown: LiveVoiceParts["voiceDown"];
      if (voice.liveVoice) {
        try {
          conversation = createLiveConversation(voiceConfig, {
            onError: (text) => print(`  live voice: ${text}`),
            ...(tape === undefined ? {} : { connect: tape.live(connectWebSocket) }),
          });
          hears.push(liveVoiceLine(parts.agent));
          if (key !== undefined) {
            const apiKey = key.value;
            voiceDown = createVoiceDown({
              checkKey: () => checkOpenAIKey(apiKey),
              warn: say,
            });
          }
        } catch (error) {
          warn(`The live voice is off: ${errorMessage(error)}`);
        }
      }
      const listen = answers?.listen;
      const localVoice =
        listen === undefined
          ? undefined
          : createLocalVoice({
              listen: (deviceId, timeoutMs, signal) => listen(deviceId, timeoutMs, signal),
              conductor,
              onError: (text) => print(`  local voice: ${text}`),
            });
      if (conversation !== undefined && localVoice !== undefined && voice.localTranscription) {
        // Should the live voice not connect, the conversation goes on with the local voice.
        conversation = withLiveVoiceFallback(conversation, localVoice, {
          tell: (deviceId, text) => parts.app()?.startSpeech(deviceId).end(text),
          log: say,
          voiceDown,
        });
        hears.push("transcription on this computer takes over when the live voice can't connect");
      }
      if (conversation === undefined && localVoice !== undefined) {
        conversation = localVoice;
        hears.push(
          parts.agent === undefined
            ? '"Hey Varys" passes what you say to your open session, without the live voice'
            : `"Hey Varys" opens a conversation with ${parts.agent.label}, without the live voice`,
        );
      }
      // Each device gets its own speech detector, to hear close speech without the wake word.
      let ears: ((deviceId: string) => Ears) | undefined;
      if (conversation !== undefined && parts.conversation.attention) {
        try {
          const detectors = await speechDetectors(
            voiceConfig.modelsDir,
            voiceConfig.settings.commandCapture,
          );
          ears = () => createEars(detectors());
        } catch (error) {
          parts.trace(
            `  speech detector unavailable, attention goes by loudness: ${errorMessage(error)}`,
          );
          ears = () => createEars();
        }
        if (tape !== undefined) ears = tape.ears(ears);
        hears.push("clear speech gets attention without the wake word");
      }
      if (ears === undefined) {
        voiceOff = parts.conversation.attention
          ? "Varys can't hear you to learn your voice: conversations are off (see `varys doctor`)."
          : `Varys learns your voice only with "conversation.attention" on in ${parts.paths.config}.`;
      } else if (!parts.conversation.onlyYourVoice) {
        voiceOff = `Telling your voice from others is off: "conversation.onlyYourVoice" is false in ${parts.paths.config}.`;
      }
      if (ears !== undefined && parts.conversation.onlyYourVoice) {
        yourVoice = await openYourVoice({
          file: join(parts.paths.home, voiceFileName),
          modelsDir: voiceConfig.modelsDir,
          trace: (line) => {
            // Once the voice is learned, the log says so; the rest is for the trace.
            const app = parts.app();
            if (line.startsWith("learned your voice:")) app?.log(line);
            else if (app === undefined) parts.trace(`  ${line}`);
            else app.record(line);
          },
        });
        hears.push(
          yourVoice.ready()
            ? "only your voice gets attention"
            : `learning your voice (${yourVoice.samples()} of ${readyVoiceSamples} so far; \`varys learn voice\` finishes it)`,
        );
      }
      // Hears whether the user is done talking or only pausing, where the microphone is heard.
      const turnModel =
        ears === undefined
          ? undefined
          : startTurnModel({ modelsDir: voiceConfig.modelsDir, trace: parts.trace });
      const speechToText = voice.speechToText;
      // Speech without the wake word is heard on this computer first, so only what may be for
      // Varys reaches a transcription in the cloud.
      const nearby =
        ears === undefined || speechToText === undefined || voice.transcribesHere === true
          ? undefined
          : await startNearbyWords({
              modelsDir: voiceConfig.modelsDir,
              print,
              log: say,
            });
      if (nearby !== undefined) {
        hears.push("nearby speech stays on this computer until it may be for Varys");
      }
      if (conversation === undefined) {
        warn("Conversations are off: they need an OpenAI key or local speech-to-text.");
      } else {
        listener = createLiveVoice({
          microphones,
          speakers: parts.server.speakers,
          speaking: parts.server.speaking,
          conductor,
          wakeWord,
          conversation,
          profile: () => ({
            userName: parts.conversation.userName,
            tone: parts.conversation.tone,
            agentLabel: parts.agent?.label,
            ...(parts.agent?.shortLabel === undefined
              ? {}
              : { agentShortLabel: parts.agent.shortLabel }),
            digest: parts.app()?.recent.digest() ?? "",
            language: parts.language,
          }),
          route: tape === undefined ? parts.tasks.route : tape.route(parts.tasks.route),
          startSpeech: (deviceId, options) =>
            parts.app()?.startSpeech(deviceId, options) ?? unheardSpeech(),
          stopSpeaking: (deviceId) => parts.app()?.stopSpeaking(deviceId),
          saying: (deviceId) => parts.app()?.sayingOn(deviceId) ?? "",
          saidAt: (deviceId) => parts.app()?.saidOn(deviceId),
          turnModel,
          watching: {
            active: () => parts.watcher()?.active() === true,
            end: (reason) => parts.watcher()?.end(reason) ?? 0,
            note: (words) => parts.watcher()?.note(words) ?? 0,
          },
          // Starts Claude while the user is still talking, so the first answer is quick.
          onOpen: (deviceId) => {
            parts.tasks.warm();
            // Where several microphones hear the place, the user is at the one that heard them.
            parts.server.places?.userHeard(deviceId);
          },
          onUnsaid: (answer) => parts.tasks.unsaid(answer),
          actedSince: parts.actedSince,
          onClose: (deviceId) => {
            parts.app()?.switchboard.conversationEnded();
            // After a chat, Varys may offer a device new to the home.
            parts.app()?.afterConversation(deviceId);
            // What the conversation taught Claude goes into the profile, quietly.
            void parts.tasks.delegate()?.remember();
          },
          onStartFresh: () => void parts.app()?.control.reset(),
          log: (line, detail) => {
            const app = parts.app();
            if (app === undefined) print(line);
            else app.log(line, detail);
          },
          voiceDown,
          nameOf: (deviceId) => parts.app()?.nameOf(deviceId) ?? deviceId,
          showTranscripts: parts.verbose,
          trace: (line) => parts.app()?.record(line),
          quietMs: parts.conversation.quietSeconds * 1000,
          ears,
          ...(yourVoice === undefined
            ? {}
            : { voice: tape === undefined ? yourVoice : tape.voice(yourVoice) }),
          onUserSpoke: (deviceId, startedAt) => parts.sight()?.userSpoke(deviceId, startedAt),
          onHeard: (deviceId, utterance) => parts.lessons()?.heard(deviceId, utterance),
          stayedQuiet: (_deviceId, why) => parts.onStayedQuiet(why),
          ...(speechToText === undefined
            ? {}
            : {
                transcribe:
                  tape === undefined
                    ? (audio) => speechToText.transcribe(audio)
                    : tape.transcribe((audio) => speechToText.transcribe(audio)),
              }),
          ...(nearby === undefined ? {} : { hearHere: (audio) => nearby.hear(audio) }),
          chime: wakeChime(),
          closingTone: closingTone(),
          ...(parts.conversation.statusSounds
            ? { heardTone: heardTone(), workingTone: workingTone() }
            : {}),
        });
        // Someone switching on the light will likely talk soon; start Claude now.
        parts.bus.subscribe("custom", (event) => {
          if (event.name === "lights_on") parts.tasks.warm();
        });
      }
    } catch (error) {
      warn(`Spoken commands are off: ${errorMessage(error)}`);
    }
  } catch (error) {
    warn(`Voice is off: ${errorMessage(error)}`);
  }

  return {
    textToSpeech,
    answers,
    yourVoice,
    voiceOff,
    tape,
    listener,
    speaks,
    hears,
    problem,
  };
}
