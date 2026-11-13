import type { DeviceListener, SpeechStart } from "../app/app.js";
import type { Unsubscribe } from "../core/event-bus.js";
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
import { createHearing, type Ears, type Hearing, type Utterance } from "../voice/attention.js";
import type { Speech } from "../voice/speech.js";
import type { VoiceCheck } from "../voice/your-voice.js";
import { type Conductor, createConductor } from "./conductor.js";
import { type Conversation, createConversation, type OpenedBy } from "./conversation.js";
import type { Routed, RouteState } from "./conversation-router.js";
import { createNoticing } from "./notice.js";
import { createDucking } from "./talk-over.js";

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
  speakers: AudioSink;
  speaking?: {
    isSpeaking(deviceId: string): boolean;
    /** Plays Varys quieter on the device while the user talks over it. */
    duck?(deviceId: string, ducked: boolean): void;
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
   * it early. `end` resolves how many watches it ended.
   */
  watching?: { active(): boolean; end(reason: string): number };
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

/**
 * Varys's conversations, on every device it follows. "Hey Varys" opens one on the device that
 * heard it (see `createConversation`). With `ears`, Varys also pays attention without the wake
 * word: clear speech close to a device that sounds like it was meant for Varys opens one, and
 * when Varys can't tell, it asks "Was that for me?". The user talking over Varys turns it down,
 * and talking on over Claude's answer stops it. Whatever Varys hears and doesn't answer is
 * traced with the reason.
 */
export function createLiveVoice(parts: LiveVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const hearings = new Map<string, Hearing>();
  const maxMs = parts.maxMs ?? 10 * 60_000;
  const hardMaxMs = Math.max(maxMs, parts.hardMaxMs ?? 3 * maxMs);
  const now = parts.now ?? Date.now;
  const conductor = parts.conductor ?? createConductor();
  const speakingOn = (deviceId: string) => parts.speaking?.isSpeaking(deviceId) === true;
  /** Varys is talking or listening for an answer on the device, so speech there isn't for it. */
  const busy = (deviceId: string) => conductor.state(deviceId) !== "idle" || speakingOn(deviceId);

  /** In the log with transcripts shown, otherwise only in the trace. */
  const detail = (line: string, extra?: ActivityDetail) => {
    if (parts.showTranscripts) parts.log(line, extra);
    else parts.trace?.(line);
  };

  const duck = parts.speaking?.duck;
  const ducking =
    duck === undefined ? undefined : createDucking({ duck, isSpeaking: speakingOn, now });

  const noticing = createNoticing({
    ...(parts.transcribe === undefined ? {} : { transcribe: parts.transcribe }),
    busy,
    speaking: speakingOn,
    ...(parts.saidAt === undefined ? {} : { saidAt: parts.saidAt }),
    ...(parts.stopSpeaking === undefined ? {} : { stopSpeaking: parts.stopSpeaking }),
    ...(parts.saying === undefined ? {} : { saying: parts.saying }),
    canOpen: (deviceId) => watched.has(deviceId) && !conversations.has(deviceId),
    open,
    learn: (deviceId, utterance) => hearings.get(deviceId)?.learn(utterance),
    nameOf: parts.nameOf,
    detail,
    ...(parts.stayedQuiet === undefined ? {} : { stayedQuiet: parts.stayedQuiet }),
    ...(parts.trace === undefined ? {} : { trace: parts.trace }),
    now,
  });

  /**
   * Opens a conversation on the device. `openedBy` is speech heard without the wake word:
   * passed on as if heard in the conversation, or asked about first.
   */
  function open(deviceId: string, openedBy?: OpenedBy): void {
    if (parts.chime !== undefined && openedBy === undefined) {
      const chime = parts.chime;
      // In turn, like everything Varys says, so a greeting waiting to be said doesn't play over it.
      conductor
        .turn(deviceId, () =>
          parts.speakers.play(
            deviceId,
            (async function* () {
              yield chime;
            })(),
          ),
        )
        .catch(() => {});
    }
    parts.onOpen?.(deviceId);
    parts.log(
      openedBy === undefined
        ? `heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`
        : `paying attention on ${parts.nameOf(deviceId)}, without the wake word…`,
      { kind: "heard" },
    );
    const conversation = createConversation({
      deviceId,
      live: parts,
      hearing: hearings.get(deviceId),
      ...(openedBy === undefined ? {} : { openedBy }),
      conductor,
      maxMs,
      hardMaxMs,
      detail,
      now,
      onEnded: () => {
        if (conversations.get(deviceId) === conversation) conversations.delete(deviceId);
        noticing.closed(deviceId);
      },
    });
    conversations.set(deviceId, conversation);
  }

  const stopWaking = parts.wakeWord.onWake((wake) => {
    const { deviceId } = wake;
    if (watched.has(deviceId) && !busy(deviceId) && !conversations.has(deviceId)) {
      // "Hey Varys" is the user: Varys learns their voice from it.
      hearings.get(deviceId)?.vouch();
      open(deviceId);
    }
  });

  /** An utterance the ears heard on the device, whoever it is for. */
  function heard(deviceId: string, utterance: Utterance): void {
    parts.onHeard?.(deviceId, utterance);
    if (utterance.voice === "user" && utterance.close) {
      parts.onUserSpoke?.(deviceId, utterance.startedAt);
    }
    if (conductor.mic(deviceId) === "answer") return;
    const conversation = conversations.get(deviceId);
    // Speech outside a conversation is checked once a pause ends it.
    if (conversation === undefined) void noticing.notice(deviceId, utterance);
    else conversation.heard(utterance);
  }

  return {
    label: "conversation",
    reset() {
      for (const conversation of conversations.values()) {
        conversation.close("the user asked to start fresh");
      }
    },
    inform(deviceId) {
      // Varys said something in another voice: the live voice keeps quiet rather than repeat it.
      conversations.get(deviceId)?.hush();
    },
    busy: (deviceId) => conversations.get(deviceId)?.busy() === true,
    ask(deviceId, question, signal) {
      return conversations.get(deviceId)?.ask(question, signal);
    },
    left(deviceId) {
      conversations.get(deviceId)?.left();
    },
    watch(deviceId): Unsubscribe {
      watched.add(deviceId);
      const hearing =
        parts.ears === undefined
          ? undefined
          : createHearing(parts.ears(deviceId), (utterance) => heard(deviceId, utterance), now, {
              ...(parts.voice === undefined ? {} : { voice: parts.voice }),
              ...(parts.trace === undefined ? {} : { trace: parts.trace }),
            });
      if (hearing !== undefined) hearings.set(deviceId, hearing);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        hearing?.accept(audio);
        if (hearing !== undefined) ducking?.heard(deviceId, hearing);
        // An agent is hearing its answer here; that answer isn't meant for the conversation.
        if (conductor.mic(deviceId) === "answer") return;
        const conversation = conversations.get(deviceId);
        if (conversation === undefined) parts.wakeWord.accept(deviceId, audio);
        else conversation.microphone(audio);
      });
      return () => {
        watched.delete(deviceId);
        hearings.delete(deviceId);
        ducking?.forget(deviceId);
        stopAudio();
        parts.wakeWord.forget(deviceId);
        conversations.get(deviceId)?.close("the device disconnected");
      };
    },
    close() {
      stopWaking();
      for (const conversation of conversations.values()) conversation.close("Varys is stopping");
    },
  };
}
