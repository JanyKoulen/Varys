import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { type App, createApp } from "../../src/app/app.js";
import { createViewSource } from "../../src/app/view-source.js";
import type { AgentStatus } from "../../src/chats/agent-registry.js";
import { hookOutput } from "../../src/chats/approve.js";
import { parseHookStatus } from "../../src/chats/notify.js";
import type { ScreenSignals } from "../../src/chats/on-screen.js";
import type { Urgency } from "../../src/chats/switchboard.js";
import { createConductor } from "../../src/conversation/conductor.js";
import { createConversationTasks } from "../../src/conversation/conversation-tasks.js";
import { createLiveVoice } from "../../src/conversation/live-voice.js";
import type { LiveVoiceParts } from "../../src/conversation/live-voice-parts.js";
import { createLocalVoice } from "../../src/conversation/local-voice.js";
import type { Unsubscribe } from "../../src/core/event-bus.js";
import { createEventBus } from "../../src/core/event-bus.js";
import { timestampNow } from "../../src/core/events.js";
import { varysPaths } from "../../src/core/paths.js";
import type { Agent, TextToSpeech, VisibleStart, WakeDetection } from "../../src/core/providers.js";
import { ensureAgentWorkspace } from "../../src/memory/workspace.js";
import { createTapeRecorder } from "../../src/recording/tape-recorder.js";
import { MIC_SAMPLE_RATE } from "../../src/sensors/binary.js";
import { createSensorHub } from "../../src/sensors/hub.js";
import { createPlaces, type PlaceSettings, type Role } from "../../src/server/places.js";
import { parseAppConfig } from "../../src/setup/config.js";
import type { Ears } from "../../src/voice/hearing.js";
import {
  type ConnectLiveSocket,
  createOpenAILiveConversation,
} from "../../src/voice/live-conversation/openai.js";
import { Secret } from "../../src/voice/secret.js";
import { unheardSpeech } from "../../src/voice/speech.js";
import type { TurnModel } from "../../src/voice/turn-model.js";
import { withoutWakePhrase } from "../../src/voice/wake-phrase.js";
import type { VoiceCheck } from "../../src/voice/your-voice.js";
import { type AgentScript, createSimAgent, type SimVarysTools } from "./agent.js";
import {
  createScriptedLive,
  type LiveBrain,
  type ScriptedLiveOptions,
  type ScriptedLiveSession,
} from "./gpt-live.js";
import { createPhone, type Overlap, type Played } from "./phone.js";
import { createSounds, type Sound, type Sounds, speechMs } from "./sounds.js";

export interface SimOptions {
  /** What the computer's screen tells about a chat as its turn ends; unset, nothing. */
  screen?: (agent: AgentStatus) => ScreenSignals;
  /** Routine files by name, as in ~/.varys/routines. */
  routines?: Record<string, string>;
  /** How GPT-Live answers the user. */
  live?: LiveBrain;
  liveOptions?: ScriptedLiveOptions;
  /**
   * Another stand-in for GPT-Live in place of the scripted one, made when the scene starts,
   * e.g. one played back from a tape.
   */
  liveStandIn?: (sounds: Sounds) => {
    connect: ConnectLiveSocket;
    sessions: ScriptedLiveSession[];
  };
  /** How the coding agent handles routine runs and voice requests. */
  agent: AgentScript;
  /** Short sounds in place of "On it." and words about the work, as `conversation.statusSounds`. */
  statusSounds?: boolean;
  /** Seconds after Varys last answered before a live conversation closes. */
  quietSeconds?: number;
  /** Whether clear close speech gets attention without the wake word; on by default. */
  attention?: boolean;
  /**
   * Who hears the user in a conversation: the live voice (default), or speech-to-text, as
   * without an OpenAI key. Either way Claude answers itself.
   */
  voice?: "live" | "local";
  /** More devices beside the phone, e.g. a speaker in the kitchen. */
  devices?: Array<{ id: string; name: string }>;
  /** Places as in config.json; one place with every device by default. */
  places?: Record<string, PlaceSettings>;
  /** The phones' microphones pick up Varys's voice between the user's words. */
  echo?: boolean;
  /**
   * How well Varys knows the user's voice: "known" from the start, "learning" from what it
   * hears, after three times. Without it, Varys goes by loudness alone.
   */
  yourVoice?: "known" | "learning";
  /**
   * Hears from how the user sounds whether they are done, in place of the turn model; without
   * it, Varys goes by the words and pauses.
   */
  turnModel?: TurnModel;
  /** How loud the TV reaches the microphone; across the room by default, -40 dB. */
  tvLevelDb?: number;
  /** The user's projects, as in projects.md, each found by its name in what the user says. */
  projects?: Array<{ name: string; folder: string }>;
  /**
   * Project requests go into Claude Code chats the user can see, as once Varys's hooks are in
   * Claude Code: a new one starts as `claude --bg` starts it, known by the short id it prints.
   */
  visibleChats?: boolean;
  /** Records a tape of the scene in this folder, wired as `varys start` wires it. */
  tapeDir?: string;
  /** What is wrong with config.json, as when Varys starts on the last copy that worked. */
  configMistake?: string;
  voiceProblem?: string;
}

const phoneId = "phone";
const ttsRate = 24_000;
const answerPauseMs = 500;
/** When every scene starts: an evening at home. */
const sceneStart = new Date(2026, 9, 20, 18, 0, 0);

/**
 * Varys wired as `varys start` wires it, in live conversation mode, with everything outside
 * the process replaced: a paired phone on the real sensor hub, scripted GPT-Live behind the
 * real client, a wake word that knows what was said, text-to-speech, a scripted coding agent
 * and a fake clock. Scenes move time forward with `wait` and say things as the user.
 */
export async function createSim(options: SimOptions) {
  const home = await mkdtemp(join(tmpdir(), "varys-sim-"));
  const paths = varysPaths({ VARYS_HOME: home });
  await ensureAgentWorkspace(paths);
  await mkdir(paths.routines, { recursive: true });
  for (const [name, text] of Object.entries(options.routines ?? {})) {
    await writeFile(join(paths.routines, `${name}.md`), text);
  }

  // Only timers and dates: file writes still finish on their own.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(sceneStart);
  const startedAt = Date.now();
  const tape =
    options.tapeDir === undefined
      ? undefined
      : createTapeRecorder({
          dir: options.tapeDir,
          start: () => ({
            user: "Alex",
            quietSeconds: options.quietSeconds ?? 30,
            voice: options.yourVoice ?? "off",
          }),
        });

  const lines: string[] = [];
  /** What the trace file would hold: the log, plus each run's whole prompt and answer. */
  const trace: string[] = [];
  const played: Played[] = [];
  const overlaps: Overlap[] = [];
  const sounds = createSounds();
  const sceneNow = () => Date.now() - startedAt;
  const hub = createSensorHub({
    log: (deviceId, line) => lines.push(`${seconds(sceneNow())} ${deviceId} ${line}`),
  });
  const bus = createEventBus();
  const config = parseAppConfig({
    conversation: {
      userName: "Alex",
      quietSeconds: options.quietSeconds ?? 30,
      attention: options.attention ?? true,
    },
    ...(options.places === undefined ? {} : { places: options.places }),
  });
  const devices = [{ id: phoneId, name: "Phone" }, ...(options.devices ?? [])];
  // As the server wires it: listeners follow places, which pick a device for each role.
  const places = createPlaces({
    places: config.places,
    devices: () => devices,
    status: (deviceId) => hub.status(deviceId),
    calling: (deviceId) => hub.calling(deviceId),
    frames: hub.frameSource,
    speakers: hub.audioSink,
    microphones: hub.audioSource,
    speaking: hub.speaking,
    frameStats: (deviceId) => hub.frameStats(deviceId),
  });
  hub.onChange(() => places.refresh());
  const phones = new Map(
    devices.map(
      ({ id }) =>
        [id, createPhone(hub, id, sounds, played, overlaps, sceneNow, options.echo)] as const,
    ),
  );
  /** What the phone's microphone delivered to Varys, one entry per stretch of a sound. */
  const microphone: string[] = [];
  hub.audioSource.onAudio(phoneId, (audio) => {
    for (const run of sounds.runs(audio)) {
      if (run.sound === undefined || run.samples <= 2) continue;
      const line = `${run.sound.source}: ${run.sound.text}`;
      if (microphone.at(-1) !== line) microphone.push(line);
    }
  });
  // The wake chime, as a sound the phones can tell apart from speech.
  const chime = () => ({
    sampleRate: ttsRate,
    channels: 1,
    samples: sounds.make("chime", "", ttsRate, 140).samples,
  });
  const phoneOf = (deviceId = phoneId) => {
    const found = phones.get(deviceId);
    if (found === undefined) throw new Error(`no sim device ${deviceId}`);
    return found;
  };
  /** Where the phone is: camera events from it happen in its place. */
  const phonePlace = () => places.placeOf(phoneId) ?? phoneId;

  // The wake word fires once "Hey Varys" has been heard to the end.
  const wakeHandlers = new Set<(wake: WakeDetection) => void>();
  const wakeHeard = new Map<Sound, number>();
  const wakeWord = {
    onWake(handler: (wake: WakeDetection) => void): Unsubscribe {
      wakeHandlers.add(handler);
      return () => wakeHandlers.delete(handler);
    },
    accept(deviceId: string, audio: Int16Array) {
      for (const run of sounds.runs(audio)) {
        const sound = run.sound;
        if (sound === undefined || !/^hey varys\b/i.test(sound.text)) continue;
        const heard = (wakeHeard.get(sound) ?? 0) + run.samples;
        wakeHeard.set(sound, heard);
        if (heard === sound.length) {
          for (const handler of [...wakeHandlers]) handler({ deviceId, at: timestampNow() });
        }
      }
    },
    forget() {},
  };

  if (tape !== undefined) wakeWord.onWake((wake) => tape.wake(wake.deviceId));

  const textToSpeech: TextToSpeech = {
    async synthesize(text) {
      const { samples } = sounds.make("tts", text, ttsRate);
      return (async function* () {
        yield { sampleRate: ttsRate, channels: 1, samples };
      })();
    },
  };

  // Hears the next thing said on a device, for questions asked outside a conversation.
  const listenForAnswer = (deviceId: string, timeoutMs: number, signal?: AbortSignal) =>
    new Promise<string>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (text: string) => {
        clearTimeout(timer);
        clearTimeout(pause);
        stop();
        resolve(text);
      };
      // Like voice activity detection: the answer ends after a short silence.
      let words = "";
      let pause: NodeJS.Timeout | undefined;
      const stop = places.microphones.onAudio(deviceId, (audio) => {
        for (const run of sounds.runs(audio)) {
          if (run.sound !== undefined && !words.includes(run.sound.text)) {
            words = `${words} ${run.sound.text}`.trim();
          }
        }
        clearTimeout(pause);
        pause = setTimeout(() => {
          // As speech-to-text does: "Hey Varys" before the words is dropped, and alone it is
          // no answer, so listening goes on.
          const said = withoutWakePhrase(words);
          words = "";
          if (said !== "") done(said);
        }, answerPauseMs);
      });
      timer = setTimeout(() => done(""), timeoutMs);
      signal?.addEventListener("abort", () => done(""), { once: true });
    });

  /**
   * How loud each kind of sound reaches a microphone: the user talks close to it, a TV or music
   * plays across the room, and Varys's own voice leaks through the echo canceller faintly.
   */
  const levels: Record<string, number> = {
    user: -18,
    tv: options.tvLevelDb ?? -40,
    music: -40,
  };
  const ears: Ears = (audio) => {
    let level = -70;
    for (const run of sounds.runs(audio)) {
      if (run.sound === undefined || run.samples <= 2) continue;
      level = Math.max(level, run.sound.levelDb ?? levels[run.sound.source] ?? -45);
    }
    return { speech: level > -70, levelDb: level };
  };
  /**
   * Tells voices apart as a speaker model would: speech that is mostly the user's is alike
   * their voice, anything else isn't. Learning keeps what it learned from, by who said it.
   */
  const learnedFrom: string[] = [];
  const mostlyUser = (speech: Int16Array[]) => {
    let user = 0;
    let total = 0;
    for (const piece of speech) {
      for (const run of sounds.runs(piece)) {
        if (run.sound === undefined) continue;
        total += run.samples;
        if (run.sound.source === "user") user += run.samples;
      }
    }
    return total > 0 && user / total > 0.5;
  };
  const yourVoice: VoiceCheck | undefined =
    options.yourVoice === undefined
      ? undefined
      : {
          threshold: 0.4,
          ready: () => options.yourVoice === "known" || learnedFrom.length >= 3,
          score: (speech) => (mostlyUser(speech) ? 0.8 : 0.05),
          learn: (speech) => {
            learnedFrom.push(mostlyUser(speech) ? "user" : "someone else");
            return `learning your voice (${learnedFrom.length} samples)`;
          },
        };
  /** Speech-to-text, as it would hear the audio: every sound's words, in order. */
  const transcribe = (audio: Int16Array) => {
    const heard: string[] = [];
    for (const run of sounds.runs(audio)) {
      if (run.sound === undefined || run.samples <= 2) continue;
      if (heard.at(-1) !== run.sound.text) heard.push(run.sound.text);
    }
    return heard.join(" ");
  };

  const scripted =
    options.liveStandIn?.(sounds) ??
    createScriptedLive(sounds, options.live ?? (() => ({})), options.liveOptions);
  const conversation = createOpenAILiveConversation({
    apiKey: new Secret("sk-sim"),
    model: "gpt-live",
    voice: "marin",
    connect: tape === undefined ? scripted.connect : tape.live(scripted.connect),
    onError: (text) => lines.push(`live conversation: ${text}`),
  });
  /** Varys's tools for the agent, once Varys is running. */
  let varysTools: SimVarysTools | undefined;
  const { agent, inFolder, tasks, remembered, watching, noted } = createSimAgent(
    options.agent,
    () => {
      if (varysTools === undefined) throw new Error("Varys isn't running yet");
      return varysTools;
    },
  );
  /** Chats started where the user can see them, each with the short id Claude Code printed. */
  const chatsStarted: Array<VisibleStart & { folder: string; id: string }> = [];
  const projectAgent = (folder: string): Agent =>
    options.visibleChats === true
      ? {
          ...inFolder(folder),
          startVisible: async (start) => {
            const id = (0x7c5dcf5d + chatsStarted.length).toString(16);
            chatsStarted.push({ ...start, folder, id });
            return { ok: true, id, open: `claude attach ${id}` };
          },
        }
      : inFolder(folder);

  let app: App | undefined;
  const conductor = createConductor();
  const conversationTasks = createConversationTasks({
    app: () => app,
    agentIn: (folder) => (folder === paths.agent ? agent : projectAgent(folder)),
    home: paths.agent,
    agentName: "claude-code",
    tools: config.agent.conversationTools,
    profile: async () => "",
    places,
    placeFolders: () => [],
    ...(options.projects === undefined ? {} : { projects: simProjects(options.projects) }),
    ...(options.visibleChats === true ? { visibleChats: async () => true } : {}),
  });
  const startSpeech = (deviceId: string, options?: { queued?: boolean }) =>
    app?.startSpeech(deviceId, options) ?? unheardSpeech();
  const voice: LiveVoiceParts["conversation"] =
    options.voice === "local"
      ? createLocalVoice({ listen: listenForAnswer, conductor })
      : conversation;
  /** When Varys turned itself down ("down") or back up ("up") because the user talked over it. */
  const ducks: string[] = [];
  /** When Varys last heard the user and stayed quiet, as `varys start` keeps it for the view. */
  let stayedQuiet: { at: number; why: string } | undefined;
  const liveVoice = createLiveVoice({
    microphones: places.microphones,
    speakers: places.speakers,
    // Turning the volume down would change the samples that tell scene sounds apart, so the
    // scene notes when it happens instead.
    speaking: {
      isSpeaking: (deviceId) => places.speaking.isSpeaking(deviceId),
      duck: (_deviceId, ducked) => ducks.push(ducked ? "down" : "up"),
    },
    conductor,
    wakeWord,
    conversation: voice,
    profile: () => ({ userName: config.conversation.userName, digest: app?.recent.digest() ?? "" }),
    route: tape === undefined ? conversationTasks.route : tape.route(conversationTasks.route),
    startSpeech,
    stopSpeaking: (deviceId) => app?.stopSpeaking(deviceId),
    saying: (deviceId) => app?.sayingOn(deviceId) ?? "",
    saidAt: (deviceId) => app?.saidOn(deviceId),
    turnModel: () => options.turnModel,
    watching,
    onOpen: () => conversationTasks.delegate()?.warm(),
    onUnsaid: (answer) => conversationTasks.unsaid(answer),
    onClose: (deviceId) => {
      app?.switchboard.conversationEnded();
      app?.afterConversation(deviceId);
      // What the conversation taught Claude goes into the profile, quietly.
      void conversationTasks.delegate()?.remember();
    },
    onStartFresh: () => void app?.control.reset(),
    log: (line) => (app === undefined ? lines.push(line) : app.log(line)),
    nameOf: (deviceId) => app?.nameOf(deviceId) ?? deviceId,
    showTranscripts: true,
    trace: (line) => app?.record(line),
    quietMs: config.conversation.quietSeconds * 1000,
    ...(config.conversation.attention
      ? { ears: tape === undefined ? () => ears : tape.ears(() => ears) }
      : {}),
    ...(yourVoice === undefined
      ? {}
      : { voice: tape === undefined ? yourVoice : tape.voice(yourVoice) }),
    transcribe:
      tape === undefined
        ? async (audio) => transcribe(audio)
        : tape.transcribe(async (audio) => transcribe(audio)),
    stayedQuiet: (_deviceId, why) => {
      stayedQuiet = { at: Date.now(), why };
    },
    chime: chime(),
    closingTone: {
      sampleRate: ttsRate,
      channels: 1,
      samples: sounds.make("tone", "closing", ttsRate, 180).samples,
    },
    ...(options.statusSounds === true
      ? {
          heardTone: {
            sampleRate: ttsRate,
            channels: 1,
            samples: sounds.make("tone", "heard", ttsRate, 80).samples,
          },
          workingTone: {
            sampleRate: ttsRate,
            channels: 1,
            samples: sounds.make("tone", "working", ttsRate, 220).samples,
          },
        }
      : {}),
  });

  // Each session's inbox socket, as Claude Code binds one per session: the user's words, as
  // Varys wrote them in.
  const inboxes = new Map<string, string[]>();
  app = createApp({
    ...(options.screen === undefined
      ? {}
      : { screenSignals: async (agent: AgentStatus) => options.screen?.(agent) ?? {} }),
    sendToSession: async (socket, text) => {
      const inbox = inboxes.get(socket);
      if (inbox === undefined) return { sent: false, reason: "gone" };
      inbox.push(/"(.*)"/.exec(text)?.[1] ?? text);
      return { sent: true };
    },
    conductor,
    onReset: () => conversationTasks.reset(),
    paths,
    config,
    bus,
    sensors: {
      frames: places.frames,
      speakers: places.speakers,
      microphones: places.microphones,
    },
    listDevices: async () => places.list().map(({ id, name }) => ({ id, name })),
    places,
    listeners: [liveVoice],
    agents: { "claude-code": agent },
    attachFrame: async () => ({ path: join(paths.frames, "sim.jpg"), release: async () => {} }),
    log: (line) => {
      lines.push(`${seconds(sceneNow())} ${line.slice(10)}`);
      trace.push(`${seconds(sceneNow())} ${line.slice(10)}`);
    },
    traceFile: (text) => trace.push(`${seconds(sceneNow())} ${text.slice(10)}`),
    showTranscripts: true,
    textToSpeech,
    listenForAnswer,
    ...(options.configMistake === undefined ? {} : { configMistake: options.configMistake }),
    ...(options.voiceProblem === undefined ? {} : { voiceProblem: options.voiceProblem }),
    // Routines and devices are read once at the start; scenes don't change them.
    routinePollMs: 3_600_000,
    devicePollMs: 3_600_000,
  });
  await app.start();
  const running = app;
  varysTools = {
    tell: (text, to, talk) => running.control.tell(text, to, talk),
    handOff: (project, request, sameChat) =>
      tape === undefined
        ? conversationTasks.handOff(project, request, sameChat)
        : tape.handOff(conversationTasks.handOff)(project, request, sameChat),
  };
  // As `varys start` wires the terminal view.
  const view = createViewSource({
    app: () => app,
    places,
    microphones: places.microphones,
    conductor,
    log: () => [],
    stayedQuiet: () => stayedQuiet,
  });

  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** Ends the scene's agent sessions. */
  const closing = new AbortController();
  let sessions = 0;

  return {
    app: running,
    /** The general chat hands a request to a project, as the MCP `handoff` tool does. */
    handOff: (project: string, request: string, sameChat?: boolean) =>
      tape === undefined
        ? conversationTasks.handOff(project, request, sameChat)
        : tape.handOff(conversationTasks.handOff)(project, request, sameChat),
    bus,
    /** The sim's own ~/.varys. */
    paths,
    /** Whether a session's inbox is there, as `varys doctor` checks it. */
    inboxAnswers: async (socket: string) => inboxes.has(socket),
    /** The coding agent's tasks so far. */
    tasks,
    /** What the user said while the agent watched them, kept with the watch. */
    noted,
    /** Chats started in projects where the user can see them, with `visibleChats`. */
    chatsStarted,
    /** Who said each bit of speech Varys learned the user's voice from. */
    learnedFrom,
    /** The quiet last turns of conversations, asking the agent to keep what it learned. */
    remembered,
    /** Each GPT-Live session so far, with what it heard, was told and said. */
    live: scripted.sessions,
    /** Everything the phone played, in order. */
    played,
    /** The log, with times since the scene started. */
    lines,
    /** The trace file, with times since the scene started. */
    trace,
    /** Milliseconds since the scene started. */
    now: sceneNow,
    /** What the terminal view shows. */
    view,
    /** Which device hears, sees and speaks in each place. */
    places,
    /** Picks a device for a role, as the console, `varys use` or "use the ... speaker" do. */
    use: (role: Role, device: string | undefined, place?: string) =>
      places.choose(role, device, place),
    /** A device goes away, e.g. a speaker unplugged or off the Wi-Fi. */
    unplug: (deviceId: string) => phoneOf(deviceId).unplug(),
    wait,
    /**
     * Waits `ms` of scene time in half-second steps. While `reading()` holds, each step first
     * gives the disk a moment of real time, since the fake clock doesn't wait for a file read
     * such as a routine's profile.
     */
    async waitWhileReading(ms: number, reading: () => boolean): Promise<void> {
      for (let waited = 0; waited < ms; waited += 500) {
        await settleDisk(reading);
        await wait(Math.min(500, ms - waited));
      }
    },
    user: {
      /** The user starts talking near a device, the phone by default; the scene goes on meanwhile. */
      startsSaying(text: string, deviceId?: string): number {
        const { samples } = sounds.make("user", text, MIC_SAMPLE_RATE);
        phoneOf(deviceId).hear(samples);
        return speechMs(text);
      },
      /** The user says something, and the scene waits until they have finished. */
      async says(text: string, deviceId?: string): Promise<void> {
        await wait(this.startsSaying(text, deviceId));
      },
    },
    /**
     * The microphone of a device, the phone by default, hears `text` from `source` for `ms`,
     * e.g. the user or a TV, as loud as `levelDb` if given. The scene goes on meanwhile.
     */
    hears(sound: {
      source: string;
      text: string;
      ms?: number;
      levelDb?: number;
      deviceId?: string;
    }): number {
      const ms = sound.ms ?? speechMs(sound.text);
      const { samples } = sounds.make(sound.source, sound.text, MIC_SAMPLE_RATE, ms, sound.levelDb);
      phoneOf(sound.deviceId).hear(samples);
      return ms;
    },
    room: {
      /**
       * Music plays in the room, e.g. a song the agent started. The phone's microphone hears
       * each line as it would someone talking.
       */
      async playsSong(lines: string[], gapMs = 1500): Promise<void> {
        for (const line of lines) {
          const { samples } = sounds.make("music", line, MIC_SAMPLE_RATE);
          phoneOf().hear(samples);
          await wait(speechMs(line) + gapMs);
        }
      },
    },
    tv: {
      /** A TV across the room says something; the scene goes on meanwhile. */
      says(text: string): number {
        const { samples } = sounds.make("tv", text, MIC_SAMPLE_RATE);
        phoneOf().hear(samples);
        return speechMs(text);
      },
    },
    camera: {
      personEntered() {
        bus.publish({ type: "person_entered", deviceId: phonePlace(), at: timestampNow() });
      },
      personLeft() {
        bus.publish({ type: "person_left", deviceId: phonePlace(), at: timestampNow() });
      },
      /** The picture jumped from dark to bright, as the lights watcher reports it. */
      lightsOn() {
        bus.publish({
          type: "custom",
          name: "lights_on",
          source: "camera",
          deviceId: phonePlace(),
          at: timestampNow(),
        });
      },
    },
    /** An agent session sends a custom event, as `varys emit` and the MCP `emit` tool do. */
    agentEmits(from: string, name: string, data?: string) {
      void running.control.emit({ name, source: from, ...(data === undefined ? {} : { data }) });
    },
    /**
     * A Claude Code session opens: its MCP server checks in and its SessionStart hook reports
     * its inbox socket. Its `inbox` collects what the user tells it.
     */
    agentOpens(name: string, role?: string) {
      const agent = { id: name.toLowerCase().replaceAll(" ", "-"), name };
      sessions += 1;
      const harnessPid = 1000 + sessions;
      const socket = `/sim/cc-socks/${harnessPid}.sock`;
      const inbox: string[] = [];
      inboxes.set(socket, inbox);
      void running.control.checkIn({
        agent,
        harnessPid,
        ...(role === undefined ? {} : { role }),
      });
      void running.control.status({ harnessPid, state: "idle", event: "SessionStart", socket });
      return {
        inbox,
        /** The agent says something through Varys, as the MCP `say` tool does. */
        says(text: string, urgency?: Urgency) {
          void running.control.say(text, undefined, agent, urgency);
        },
        status(state: "working" | "waiting" | "approval" | "idle", note?: string) {
          void running.control.status({
            harnessPid,
            state,
            ...(state === "waiting" ? { event: "Stop" } : {}),
            ...(note === undefined ? {} : { note }),
          });
        },
        /** Its turn ends with this last message, as the Stop hook reports it. */
        answers(text: string) {
          void running.control.status({
            harnessPid,
            state: "waiting",
            event: "Stop",
            note: text,
            reply: text,
          });
        },
      };
    },
    /**
     * A Claude Code session the user opened themselves, terminal or desktop app, known to Varys
     * only through its hooks: each step sends the payload Claude Code gives its hooks, turned
     * into a report as `varys notify` does, with the session's inbox socket. Its `inbox`
     * collects what the user tells it; `inbox: false` is a Claude Code too old to have one.
     */
    sessionHooks(
      sessionId: string,
      folder: string,
      harnessPid?: number,
      options: { inbox?: boolean } = {},
    ) {
      const socket = options.inbox === false ? undefined : `/sim/cc-socks/${sessionId}.sock`;
      const inbox: string[] = [];
      if (socket !== undefined) inboxes.set(socket, inbox);
      const report = async (payload: Record<string, unknown>) => {
        const status = parseHookStatus({ session_id: sessionId, cwd: folder, ...payload });
        if (status === undefined) return;
        const pid = harnessPid === undefined ? {} : { harnessPid };
        if (status.end) {
          if (socket !== undefined) inboxes.delete(socket);
          await running.control.checkOut(undefined, { ...status, ...pid });
          return;
        }
        await running.control.status({
          ...status,
          ...pid,
          harness: "claude-code",
          ...(socket === undefined ? {} : { socket }),
        });
      };
      return {
        inbox,
        /** The session closed without its SessionEnd hook, e.g. it crashed. */
        crashes: () => {
          if (socket !== undefined) inboxes.delete(socket);
        },
        starts: () => report({ hook_event_name: "SessionStart", source: "startup" }),
        prompts: (prompt: string) => report({ hook_event_name: "UserPromptSubmit", prompt }),
        asksApproval: (message: string) =>
          report({
            hook_event_name: "Notification",
            notification_type: "permission_prompt",
            message,
          }),
        stops: (lastLine: string) =>
          report({ hook_event_name: "Stop", last_assistant_message: lastLine }),
        ends: () => report({ hook_event_name: "SessionEnd", reason: "prompt_input_exit" }),
      };
    },
    /**
     * An agent session asks the user something through Varys, as the MCP `ask` tool does. The
     * answer is recorded once it comes back.
     */
    agentAsks(from: string, question: string, timeoutMs = 120_000) {
      const asked = {
        answer: undefined as string | undefined,
        at: undefined as number | undefined,
      };
      const id = from.toLowerCase().replaceAll(" ", "-");
      void running.control
        .ask(question, { from, timeoutMs, agent: { id, name: from } })
        .then((answer) => {
          asked.answer = answer;
          asked.at = sceneNow();
        });
      return asked;
    },
    /**
     * A Claude Code session hits "Allow?" and its PermissionRequest hook asks Varys, as
     * `varys approve` does. `answeredOnScreen()` is the user tapping the prompt instead.
     */
    sessionAsksPermission(
      session: { id: string; folder: string },
      toolName: string,
      toolInput: Record<string, unknown>,
    ) {
      const hook = new AbortController();
      const asked = {
        result: undefined as { decision: string; answer: string } | undefined,
        output: undefined as string | undefined,
        answeredOnScreen: () => {
          hook.abort();
          // Claude Code goes on, and its Stop hook reports the session done.
          void running.control.status({ sessionId: session.id, state: "waiting", event: "Stop" });
        },
      };
      void running.control
        .approve(
          { toolName, toolInput: toolInput, sessionId: session.id, folder: session.folder },
          hook.signal,
        )
        .then((result) => {
          asked.result = result;
          asked.output = hook.signal.aborted ? "{}" : hookOutput(result.decision, result.answer);
        });
      return asked;
    },
    /** When Varys turned itself down or back up because the user talked over it. */
    ducks,
    /** Stretches where a phone played two sounds at the same time. */
    overlaps(): Overlap[] {
      return overlaps;
    },
    /** What the phone's microphone passed on to Varys, as "source: text" lines. */
    microphone,
    /**
     * What the phone played, as "source: text" lines, for readable assertions. Speech said
     * sentence by sentence without a break between them reads as one line.
     */
    heard(): string[] {
      const heard: Played[] = [];
      for (const entry of played) {
        const last = heard.at(-1);
        const follows =
          last !== undefined &&
          last.device === entry.device &&
          last.source === entry.source &&
          entry.source === "tts" &&
          Math.abs(entry.start - last.end) < 1;
        if (follows)
          heard[heard.length - 1] = { ...last, text: `${last.text} ${entry.text}`, end: entry.end };
        else heard.push(entry);
      }
      return heard.map((entry) => `${entry.source}: ${entry.text}`.trimEnd());
    },
    async stop() {
      closing.abort();
      view.close();
      // Stopping waits for speech and sessions to close, which takes time on the fake clock, and
      // for files to be written, which takes real time: a busy machine may finish a write only
      // after the scene's clock has moved on, so the clock keeps moving until it has stopped.
      let stopped = false;
      const stopping = running.stop().finally(() => {
        stopped = true;
      });
      for (let waited = 0; waited < 60_000 && !stopped; waited += 500) {
        await settleDisk(() => !stopped);
        await wait(500);
      }
      await stopping;
      tape?.close();
      places.close();
      for (const phone of phones.values()) phone.hangUp();
      vi.useRealTimers();
      // A write nothing waits on, such as the speech cache, can still land as the folder goes.
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** Real time a step may give the disk at most, for a slow or busy machine. */
const diskMs = 1000;
/** Turns of the event loop without a file operation in flight after which the disk is done. */
const idleTurns = 10;

/**
 * Gives the disk real time while `reading()` holds, until no file operation has been in flight
 * for a few turns of the event loop: then what the scene waits for needs scene time instead,
 * and spinning on would only burn real time.
 */
async function settleDisk(reading: () => boolean): Promise<void> {
  const until = performance.now() + diskMs;
  let idle = 0;
  while (reading() && idle < idleTurns && performance.now() < until) {
    await new Promise((resolve) => setImmediate(resolve));
    const busy = process.getActiveResourcesInfo().some((name) => name.startsWith("FSReq"));
    idle = busy ? 0 : idle + 1;
  }
}

function seconds(ms: number): string {
  return `+${(ms / 1000).toFixed(1)}s`;
}

export type Sim = Awaited<ReturnType<typeof createSim>>;

/** Projects as projects.md lists them; the user names one by its name. */
function simProjects(list: Array<{ name: string; folder: string }>) {
  const projects = list.map((project) => ({ ...project, words: [] }));
  return {
    list: () => projects,
    named: (said: string) =>
      projects.filter((project) => new RegExp(`\\b${project.name}\\b`, "i").test(said)),
  };
}
