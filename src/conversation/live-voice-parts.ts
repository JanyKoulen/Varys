import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  HandOff,
  Pcm16Mono16k,
  VoiceProfile,
  WakeWord,
} from "../core/providers.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Ears, Utterance } from "../voice/hearing.js";
import type { Speech, SpeechStart } from "../voice/speech.js";
import type { TurnModel } from "../voice/turn-model.js";
import type { VoiceCheck } from "../voice/your-voice.js";
import type { Conductor } from "./conductor.js";
import type { Routed, RouteState } from "./conversation-router.js";

// What a conversation is made of, shared by the live voice that opens conversations on each
// device (live-voice.ts), each open conversation (conversation.ts) and the voices that hear in
// one (local-voice.ts, or GPT-Live in src/voice).

export interface LiveTranscript {
  speaker: "user" | "assistant";
  text: string;
}

/**
 * What hears the user in one conversation, as a part Varys plugs in: GPT-Live, which hears the
 * microphone, hands on what the user says and may offer a filler such as "On it.", or, without
 * an OpenAI key, speech-to-text that hands on each thing the user says. It never answers: Varys
 * decides when the user is done and what to do with their words, and the agent answers.
 */
export interface LiveVoiceSession {
  sendAudio(samples: Pcm16Mono16k): void;
  onTranscript(handler: (update: LiveTranscript) => void): () => void;
  readonly ended: Promise<void>;
  readonly endReason: string | undefined;
  /**
   * Background the live voice keeps but doesn't say, e.g. what the user said to Varys before
   * the conversation opened. Held until it is connected.
   */
  inform?(text: string): void;
  /**
   * Words the user said just before the conversation opened, for a voice that hears words
   * rather than audio. A voice without it is sent the audio instead.
   */
  hear?(words: string): void;
  /** What the user said so far is dealt with, so it doesn't go with the next hand-off. */
  forget?(): void;
  close(): Promise<void>;
}

export interface LiveVoiceParts {
  microphones: AudioSource;
  /**
   * Hears from how the user sounds whether they are done talking or only pausing, once it has
   * loaded; without it, the words and timers tell.
   */
  turnModel?: () => TurnModel | undefined;
  speakers: AudioSink;
  speaking?: {
    isSpeaking(deviceId: string): boolean;
    /** Plays Varys quieter on the device while the user talks over it. */
    duck?(deviceId: string, ducked: boolean): void;
    /** Turns down what else the device's speaker plays, such as music, or back up. */
    quieter?(deviceId: string, on: boolean): void;
  };
  wakeWord: WakeWord & {
    accept(deviceId: string, audio: Pcm16Mono16k): void;
    forget(deviceId: string): void;
  };
  conversation: {
    start(profile: VoiceProfile, handOff: HandOff, deviceId: string): LiveVoiceSession;
  };
  profile: () => VoiceProfile;
  /** Decides where the user's words go: Varys's own reply, an open session, or Claude. */
  route: (words: string, state: RouteState) => Promise<Routed>;
  /**
   * Starts saying text on the device in Varys's one voice, sentence by sentence as it is
   * written, after whatever is being said there; `queued: false` says it now, for a caller that
   * already has the device's turn.
   */
  startSpeech: (deviceId: string, options?: SpeechStart) => Speech;
  log: (line: string, detail?: ActivityDetail) => void;
  /**
   * What to tell the user when the live voice ended a conversation by itself, with its end
   * reason, as when it couldn't connect or OpenAI turned it down: one sentence that says why
   * Varys can't hear them and what to do. Undefined says nothing, as for an ending that needs no
   * word.
   */
  voiceDown?: (reason: string) => Promise<string | undefined>;
  nameOf: (deviceId: string) => string;
  showTranscripts: boolean;
  /** Gets the detail `log` leaves out while transcripts aren't shown, for the trace file. */
  trace?: (line: string) => void;
  /**
   * A conversation stays open this long after Varys last answered, without the wake word,
   * while nothing is being worked on.
   */
  quietMs: number;
  /**
   * Hears each device's microphone for close, clear speech. With it, speech without the wake
   * word gets Varys's attention, and talking over Claude's answer stops it.
   */
  ears?: (deviceId: string) => Ears;
  /**
   * Tells the user's voice from others once it has learned it, from "Hey Varys" and speech
   * that names Varys. With it, a TV or a guest doesn't get Varys's attention however close.
   */
  voice?: VoiceCheck;
  /**
   * Told when the user spoke on a device in their own voice (once Varys knows it), with when
   * they started, e.g. to learn the face in view then.
   */
  onUserSpoke?: (deviceId: string, startedAt: number) => void;
  /**
   * Told each utterance the ears hear on a device, whoever it is for, e.g. for a lesson that
   * learns the user's voice while the microphone is taken from the wake word.
   */
  onHeard?: (deviceId: string, utterance: Utterance) => void;
  /** Turns speech heard outside a conversation into words, to tell whether it was for Varys. */
  transcribe?: (audio: Pcm16Mono16k) => Promise<string>;
  /**
   * Hears speech outside a conversation on this computer first, so only speech that may be for
   * Varys goes on to `transcribe`. Left out when `transcribe` runs on this computer.
   */
  hearHere?: (audio: Pcm16Mono16k) => Promise<string>;
  /** Told when speech heard outside a conversation wasn't for Varys, with why; not the words. */
  stayedQuiet?: (deviceId: string, why: string) => void;
  /** Decides where each device's microphone goes; shared with the app's speech queue. */
  conductor?: Conductor;
  /** Stops at once whatever Varys is saying on the device. */
  stopSpeaking?: (deviceId: string) => void;
  /**
   * When Varys last finished saying something on the device that was heard: a question soon
   * after, without its name, is likely about it.
   */
  saidAt?: (deviceId: string) => number | undefined;
  /**
   * What Varys is saying on the device now, as far as it has gone: words heard back from it
   * are its own voice, not the user's.
   */
  saying?: (deviceId: string) => string;
  /**
   * What Varys is watching for agents, e.g. the user doing a set of push-ups: "I'm done" ends
   * it early. `end` resolves how many watches it ended, and `note` keeps what the user said
   * with how many watches go on.
   */
  watching?: { active(): boolean; end(reason: string): number; note(words: string): number };
  /**
   * How long a conversation runs before it closes at the next pause, since a live session
   * costs money while it is open. A conversation still going back and forth carries on.
   */
  maxMs?: number;
  /** Hard limit on one conversation, however lively; three times `maxMs` by default. */
  hardMaxMs?: number;
  /** The user asked to start fresh, e.g. "clear the cache". Called once Varys confirmed it. */
  onStartFresh?: () => void;
  /**
   * Claude's answer was let go before it was said, as the user went on to something new: told
   * so the next request knows the user hasn't heard it.
   */
  onUnsaid?: (answer: string) => void;
  /**
   * Whether Varys did something for the user since then that shows by itself, such as a move
   * on the screen: Claude saying nothing after it answered them all the same.
   */
  actedSince?: (since: number) => boolean;
  /** Called when a conversation opens, before the user has said what they want. */
  onOpen?: (deviceId: string) => void;
  /** Called once a conversation has ended, e.g. after a quiet spell. */
  onClose?: (deviceId: string) => void;
  /** Played the moment the wake word is heard, so the user knows to talk. */
  chime?: AudioChunk;
  /** Played softly when Varys closes a conversation, so the user knows it stopped listening. */
  closingTone?: AudioChunk;
  /**
   * Played once Varys has taken a request, in place of a filler such as "On it.". Without it,
   * the filler is said.
   */
  heardTone?: AudioChunk;
  /**
   * Played once when Claude works a while on a request, in place of a few words about what it
   * is doing. Without it, the words are said.
   */
  workingTone?: AudioChunk;
  now?: () => number;
}
