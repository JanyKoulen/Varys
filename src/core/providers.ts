import type { Unsubscribe } from "./event-bus.js";

// The seams Varys plugs its parts in through: microphones and speakers (`AudioSource`,
// `AudioSink`), cameras (`FrameSource`), wake word, speech-to-text, text-to-speech, the live voice,
// person detection and coding agents (`Agent`, `AgentSession`). Each is an interface here and one
// file per provider elsewhere, so a new voice, camera or agent is added without changing the parts
// that use it. The tests' stand-ins (`test/fakes.ts`) implement the same interfaces.

/** Raw PCM, signed 16-bit little-endian samples, mono, 16 kHz. */
export type Pcm16Mono16k = Int16Array;

/** One piece of synthesized or streamed audio, as signed 16-bit PCM. */
export interface AudioChunk {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

export type AudioStream = AsyncIterable<AudioChunk>;

/** A single encoded JPEG image. */
export type JpegBytes = Uint8Array;

export interface SpeechToText {
  transcribe(audio: Pcm16Mono16k): Promise<string>;
}

export interface TextToSpeech {
  /** Once `signal` aborts, the audio stops and nothing more is downloaded or generated. */
  synthesize(text: string, voice?: string, signal?: AbortSignal): Promise<AudioStream>;
}

export interface WakeDetection {
  deviceId: string;
  at: string;
}

export interface WakeWord {
  onWake(handler: (wake: WakeDetection) => void): Unsubscribe;
}

/** What a live voice session is told about the user when it starts. */
export interface VoiceProfile {
  userName: string;
  tone?: string;
  /** The agent that does the work, e.g. "Claude Code". */
  agentLabel?: string;
  /** What its sessions are called aloud, e.g. "Claude"; the agent's name when not set. */
  agentShortLabel?: string;
  /** Short summary of what is happening right now, e.g. "just got home, 2 PRs waiting". */
  digest: string;
  /** The language the user speaks with Varys, by name, e.g. "Swedish"; English when not set. */
  language?: string;
}

/**
 * Gives Varys the user's words, as heard, when the live voice hands them on. Resolves once Varys
 * has decided what to do with them; it never rejects. The live voice says nothing about them:
 * Varys and the agent do all the talking.
 */
export type HandOff = (words: string) => Promise<void>;

export interface LiveSession {
  /** Resolves when the session has ended, for whatever reason. */
  readonly ended: Promise<void>;
  close(): Promise<void>;
}

export interface LiveConversation {
  start(profile: VoiceProfile, handOff: HandOff): LiveSession;
}

export interface PersonDetection {
  person: boolean;
  /** Confidence between 0 and 1. */
  score: number;
  /** The frame's average brightness from 0 to 255, when the detector measured it. */
  brightness?: number;
  /** The faces in the frame, when the detector looked for them (only with a person in view). */
  faces?: SeenFace[];
  /** The everyday things besides people in the frame, e.g. a cat or a cup, strongest first. */
  objects?: SeenObject[];
}

/** One kind of thing in a camera frame, e.g. two cups. */
export interface SeenObject {
  /** One of `objectNames`, e.g. `cell_phone`. */
  name: string;
  /** How sure the detector is of each one it found, between 0 and 1, most sure first. */
  scores: number[];
}

/** A face in a camera frame. Only numbers are kept, never the picture. */
export interface SeenFace {
  /** Width of the face in frame pixels. */
  size: number;
  /** How far the head is turned from the camera, in eye widths: about 0 facing it. */
  turn: number;
  /** 128 numbers, unit length, alike for the same person; only for faces big enough to tell. */
  embedding?: number[];
  /** Where the face is, as fractions of the frame's width and height. */
  box?: FaceBox;
}

/** A rectangle in a frame, as fractions of its width and height, from the top left. */
export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PersonDetector {
  /**
   * Checks one frame. `camera` says which camera's it is, so a detector may skip a frame of a
   * camera whose view hasn't changed.
   */
  detect(frame: JpegBytes, camera?: string): Promise<PersonDetection>;
}

/** One full-quality still a camera took when asked, and a smaller copy of it to look at. */
export interface Photo {
  jpeg: JpegBytes;
  preview: JpegBytes;
}

export interface FrameSource {
  /** Rejects if the device is unknown or has not sent a frame yet. */
  latestFrame(deviceId: string): Promise<JpegBytes>;
  /**
   * Has the device's camera take one full-quality still now. Resolves undefined when the device
   * can't take photos, only stream frames; rejects when it tried and failed or took too long.
   */
  takePhoto?(deviceId: string): Promise<Photo | undefined>;
}

export interface AudioSource {
  /** Calls the handler with each piece of microphone audio from the device as it arrives. */
  onAudio(deviceId: string, handler: (audio: Pcm16Mono16k) => void): Unsubscribe;
}

export interface AudioSink {
  /**
   * Resolves when playback has finished. Once `signal` aborts, the device goes quiet at once,
   * including audio it was already sent, and this resolves.
   */
  play(deviceId: string, audio: AudioStream, signal?: AbortSignal): Promise<void>;
  /**
   * Whether the device plays whole lines, as a speaker Varys casts to does: it reads all of the
   * audio before any of it is heard. Left out, it streams the audio as it comes.
   */
  playsLines?(deviceId: string): boolean;
}

/**
 * A capability a run may use. Each agent adapter translates grants into its own flags,
 * and must refuse a run it cannot restrict to exactly these grants.
 */
export type ToolGrant =
  /**
   * Whatever the user's own agent settings allow: their permission rules, MCP servers and
   * connectors. Nothing outside those rules is added, and nothing prompts.
   */
  | { kind: "user" }
  /** Read files in the agent's working folder. */
  | { kind: "read" }
  /** Edit files matching these globs, relative to the agent's working folder. */
  | { kind: "edit"; paths: string[] }
  /** Run shell commands that start with this argument prefix, e.g. ["gh", "pr", "list"]. */
  | { kind: "shell"; prefix: string[] }
  /** Use an MCP server, optionally limited to some of its tools. */
  | { kind: "mcp"; server: string; tools?: string[] }
  | { kind: "web" }
  /** Drive the user's web browser, optionally limited to some of its tools. */
  | { kind: "browser"; tools?: string[] };

/** A run's progress: its process started, or it called a tool, with a short summary of the input. */
export type AgentProgress = { type: "started" } | { type: "tool"; name: string; input?: string };

export interface AgentRequest {
  /** Unique per run. Exported to the agent process as VARYS_RUN. */
  runId: string;
  prompt: string;
  /**
   * The user asked for this just now, out loud or typed, so Varys never holds it back. Runs
   * Varys starts by itself (routines, looking back over a conversation, judging when to speak)
   * leave it unset: too many of those in an hour are stopped, in case something keeps starting
   * them.
   */
  asked?: boolean;
  tools: ToolGrant[];
  /** Absolute paths of images inside the agent's working folder. */
  images?: string[];
  /** Continue an earlier session. Only used for spoken follow-ups. */
  resumeSessionId?: string;
  /**
   * Continues `resumeSessionId` in a new copy, which gets an id of its own, leaving the original
   * as it is: e.g. one the user moved into another app, which runs it from then on.
   */
  forkSession?: boolean;
  /** Whether the agent keeps the session so it can be resumed later. */
  persist: boolean;
  timeoutMs: number;
  maxTurns?: number;
  /** Overrides the model configured for the agent, for this run only. */
  model?: string;
  /**
   * Called when the process starts and when it uses its first tool.
   * Set only while timing a run: Claude then streams events instead of one JSON result.
   */
  onProgress?: (event: AgentProgress) => void;
  /** Gets the spoken answer piece by piece while it is written, when the agent can stream it. */
  onText?: (text: string) => void;
}

export type AgentError =
  | "timeout"
  | "auth"
  | "rate_limit"
  | "denied"
  | "crash"
  | "unavailable"
  /** The agent couldn't reach its service over the network, e.g. the computer is offline. */
  | "offline"
  /** The agent's service doesn't take the model it was set to use: asking again can't help. */
  | "model"
  /** Dropped from the run queue because newer runs were waiting. */
  | "busy"
  /** Too many runs nobody asked for started within the hour (`maxUnaskedRunsPerHour`). */
  | "run_limit"
  /** Cancelled through the abort signal. */
  | "cancelled";

export interface AgentReply {
  ok: boolean;
  /** What Varys should say, at most two short sentences. Empty when there is nothing to say. */
  spoken: string;
  sessionId?: string;
  /** The agent's own cost estimate, when it reports one. */
  costUsd?: number;
  /** Tokens the run used, when the agent reports them. */
  usage?: TokenUsage;
  /**
   * How much the session holds after this turn, in tokens: what the next turn reads back. Set
   * when the agent reports it.
   */
  contextTokens?: number;
  error?: AgentError;
  /** With error `model`: the model the service turned down, when the agent knows it. */
  model?: string;
  /** Human-readable detail for logs and the console. Never spoken verbatim. */
  detail?: string;
}

export interface TokenUsage {
  /** Input tokens read fresh, including those written to the prompt cache. */
  inputTokens: number;
  /** Input tokens read back from the prompt cache. */
  cachedTokens: number;
  outputTokens: number;
}

export interface AgentAvailability {
  ok: boolean;
  reason?: string;
  /** Not ok, but its program is on this computer: it isn't signed in, say, or didn't answer. */
  installed?: true;
}

export interface Agent {
  readonly name: string;
  /**
   * Before a step that sends, deletes, buys or pushes code with the user's own tools, its runs
   * ask the user out loud through Varys (Claude Code's permission hooks), so a run can take such
   * a step when it was asked to. Without it, nothing asks but the run itself.
   */
  readonly asksAloud?: boolean;
  available(): Promise<AgentAvailability>;
  run(request: AgentRequest, signal?: AbortSignal): Promise<AgentReply>;
  /** Starts a long-lived conversation, for agents that can keep one process running. */
  openSession?(options: AgentSessionOptions): AgentSession;
  /**
   * Starts a session in the agent's own list of sessions, where the user can open it, read it
   * and type in it, as if they had started it themselves. It reaches Varys the way the user's
   * own sessions do, through their hooks. Only for agents that have such sessions.
   */
  startVisible?(start: VisibleStart): Promise<VisibleSession>;
}

/** A session to start where the user can see it. */
export interface VisibleStart {
  /** Its first message, as the session shows it. */
  prompt: string;
  /** A few words naming it in the agent's list of sessions, e.g. "count the commits". */
  name: string;
  tools: ToolGrant[];
  /**
   * Carries on this session, e.g. the user's latest chat in the folder, instead of starting a
   * new one. It keeps its own name.
   */
  resume?: string;
}

/** What became of starting a session where the user can see it. */
export type VisibleSession =
  | {
      ok: true;
      /**
       * The agent's own id for it: the session id its hooks report, or the start of it, like
       * the short id `claude attach` takes.
       */
      id: string;
      /** The command that opens it in a terminal. */
      open: string;
    }
  | { ok: false; reason: string };

export interface AgentSessionOptions {
  /** Unique per session. Exported to the agent process as VARYS_RUN. */
  runId: string;
  tools: ToolGrant[];
  /** Picks up an earlier session's context. */
  resumeSessionId?: string;
  /** Picks it up in a new copy, leaving the original as it is. See `AgentRequest.forkSession`. */
  forkSession?: boolean;
  model?: string;
  maxTurns?: number;
  /**
   * A reply no turn was waiting for: the agent started a turn by itself, e.g. to report on work
   * it left running in the background, or to answer words added just as a turn ended. `typed`
   * holds what the user typed into the session themselves, e.g. in the Claude app, when that
   * is what the reply answers: they are reading it there.
   */
  onUnprompted?: (reply: AgentReply, typed?: string) => void;
  /**
   * Lists the session where the user's own chats are, e.g. in the Claude app, so they can read
   * along and type in it while it runs. Agents that can't, leave it alone.
   */
  show?: SessionShow;
}

/** How a session shows in the user's list of chats, and what to tell once it does. */
export interface SessionShow {
  /** Its name in the list, e.g. "Varys, Thursday Nov 12". */
  name: string;
  /** The list's id for this chat from an earlier process, so it stays one entry. */
  rejoin?: string;
  /** Told once the chat shows, or why it can't. */
  onShown?: (shown: ShownChat) => void;
}

/** Where a session shows: the list's id for it and a link that opens it, or why it doesn't. */
export type ShownChat = { ok: true; id: string; url: string } | { ok: false; reason: string };

export interface AgentTurn {
  prompt: string;
  /**
   * The user asked for this just now, out loud or typed, so Varys never holds it back. Runs
   * Varys starts by itself (routines, looking back over a conversation, judging when to speak)
   * leave it unset: too many of those in an hour are stopped, in case something keeps starting
   * them.
   */
  asked?: boolean;
  /** Absolute paths of JPEG or PNG images, sent along with the prompt. */
  images?: string[];
  timeoutMs: number;
  onProgress?: (event: AgentProgress) => void;
  /** Gets the spoken answer piece by piece while it is written, when the agent can stream it. */
  onText?: (text: string) => void;
}

/**
 * One agent process kept running between turns, so follow-ups skip the start-up and keep the
 * conversation's context. Turns run one at a time.
 */
export interface AgentSession {
  send(turn: AgentTurn, signal?: AbortSignal): Promise<AgentReply>;
  /**
   * Adds the user's words to the turn that is running, without starting another. The agent
   * reads them at its next step and usually answers both in that turn's reply. False when no
   * turn is running or the agent can't take words mid-turn: use `send` then.
   */
  steer?(prompt: string): boolean;
  /**
   * Shortens the session in place: the agent replaces what it holds with a summary written with
   * `focus` in mind, and the session keeps its id. Runs as a turn of its own, after any turn
   * already sent. Resolves true once shortened, false when it wasn't, e.g. because `signal`
   * aborted first.
   */
  compact?(focus: string, signal?: AbortSignal): Promise<boolean>;
  /** False once the process has ended; a new session is needed then. */
  readonly alive: boolean;
  close(): Promise<void>;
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
   * resolves with undefined if it couldn't ask after all. Calls `asked` once the question has
   * been said, which may be a while after, when Varys first finishes what it is saying.
   */
  ask?(
    deviceId: string,
    question: string,
    signal: AbortSignal,
    asked?: () => void,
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
  /**
   * Whether what was said on the device since `since` was in the user's voice: `you` false when
   * it was someone else's, a TV, or too far away to tell. Undefined while Varys doesn't know the
   * user's voice or doesn't hear the device.
   */
  yourVoice?(deviceId: string, since: number): { you: boolean; why: string } | undefined;
  close(): void;
}
