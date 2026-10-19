import type { Unsubscribe } from "../core/event-bus.js";
import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  AudioStream,
  Delegate,
  Pcm16Mono16k,
  VoiceProfile,
  WakeWord,
} from "../core/providers.js";
import type { DeviceListener } from "./app.js";

export interface LiveTranscript {
  speaker: "user" | "assistant";
  text: string;
}

/** The parts of a GPT-Live session that `varys start` uses. */
export interface LiveVoiceSession {
  sendAudio(samples: Pcm16Mono16k): void;
  readonly audio: AudioStream;
  onTranscript(handler: (update: LiveTranscript) => void): () => void;
  readonly ended: Promise<void>;
  readonly endReason: string | undefined;
  tell?(text: string): boolean;
  close(): Promise<void>;
}

export interface LiveVoiceParts {
  microphones: AudioSource;
  speakers: AudioSink;
  speaking?: { isSpeaking(deviceId: string): boolean };
  wakeWord: WakeWord & {
    accept(deviceId: string, audio: Pcm16Mono16k): void;
    forget(deviceId: string): void;
  };
  conversation: { start(profile: VoiceProfile, delegate: Delegate): LiveVoiceSession };
  profile: () => VoiceProfile;
  delegate: Delegate;
  log: (line: string) => void;
  nameOf: (deviceId: string) => string;
  showTranscripts: boolean;
  idleMs: number;
  /** While true for a device, its microphone goes to neither the wake word nor the session. */
  paused?: (deviceId: string) => boolean;
  /** Hard limit on one conversation, since a live session costs money while it is open. */
  maxMs?: number;
  /** The user asked to start fresh, e.g. "clear the cache". Called once Varys confirmed it. */
  onStartFresh?: () => void;
  /** Called when a conversation opens, before the user has said what they want. */
  onOpen?: (deviceId: string) => void;
  /** Played the moment the wake word is heard, so the user knows to talk. */
  chime?: AudioChunk;
  now?: () => number;
}

interface Conversation {
  session: LiveVoiceSession;
  idle: NodeJS.Timeout | undefined;
  limit: NodeJS.Timeout;
  delegating: number;
  /** Agent questions waiting for an answer in this conversation. */
  asking: number;
  /** When the last answer to an agent's question was heard. */
  answeredAt: number | undefined;
  speaker: LiveTranscript["speaker"] | undefined;
  line: string;
}

/**
 * "Hey Varys" opens a GPT-Live conversation on the device that heard it. While it is open, that
 * microphone streams to the session and the session's voice plays on the device's speaker.
 * Tasks are handed to the coding agent through `delegate`. The conversation closes after a
 * quiet spell, or when the model ends it.
 */
/** How long the model may take to start saying an agent's message. */
const startWaitMs = 5000;
const maxSayMs = 60_000;
const quietMs = 700;
const pollMs = 100;
/** An answer is complete once the user stops for this long, if Varys hasn't replied yet. */
const answerPauseMs = 1500;
/** A hand-off this soon after an answer was heard is the model passing on that answer. */
const answerEchoMs = 8000;

/** "Start fresh", "clear the cache", "new conversation", "forget this conversation". */
const startFresh =
  /\b(start (fresh|over|again from scratch)|clear (the |your )?(cache|context|conversation)|(start a |a )?new conversation|forget (this|the|our) conversation|reset (the |this )?conversation)\b/i;

export function createLiveVoice(parts: LiveVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const maxMs = parts.maxMs ?? 10 * 60_000;
  const now = parts.now ?? Date.now;

  function flush(deviceId: string, conversation: Conversation): void {
    const text = conversation.line.trim();
    if (text !== "") {
      if (conversation.speaker === "assistant") {
        parts.log(`Varys: "${text}"`);
      } else if (parts.showTranscripts) {
        parts.log(`${parts.nameOf(deviceId)} heard: "${text}"`);
      }
      if (
        conversation.speaker === "user" &&
        parts.onStartFresh !== undefined &&
        startFresh.test(text)
      ) {
        void freshStart(deviceId, conversation);
      }
    }
    conversation.line = "";
  }

  /** Confirms out loud, then ends the conversation and forgets the agent's context. */
  async function freshStart(deviceId: string, conversation: Conversation): Promise<void> {
    const wasSpeaking = parts.speaking?.isSpeaking(deviceId) === true;
    if (conversation.session.tell?.("Starting fresh. Say only: Okay, starting fresh.") === true) {
      await playedOut(deviceId, wasSpeaking);
    }
    parts.onStartFresh?.();
  }

  function restartIdle(conversation: Conversation): void {
    clearTimeout(conversation.idle);
    conversation.idle = undefined;
    if (conversation.delegating > 0) {
      return;
    }
    conversation.idle = setTimeout(() => {
      void conversation.session.close();
    }, parts.idleMs);
    conversation.idle.unref?.();
  }

  function open(deviceId: string): void {
    const wokeAt = now();
    /** With transcripts shown, times each step from the wake word, to see where time goes. */
    const timed = (line: string) =>
      parts.showTranscripts ? `+${((now() - wokeAt) / 1000).toFixed(1)}s ${line}` : line;
    if (parts.chime !== undefined) {
      const chime = parts.chime;
      parts.speakers
        .play(
          deviceId,
          (async function* () {
            yield chime;
          })(),
        )
        .catch(() => {});
    }
    parts.onOpen?.(deviceId);
    let conversation: Conversation | undefined;
    const delegate: Delegate = async (task) => {
      // The model may hand on the answer to an agent's question as a new task; that agent
      // already has it.
      if (
        conversation !== undefined &&
        (conversation.asking > 0 || now() - (conversation.answeredAt ?? -Infinity) < answerEchoMs)
      ) {
        if (parts.showTranscripts) parts.log(timed("kept the answer from becoming a new task"));
        return "That was the answer to the agent's question, and the agent already has it. Don't say anything about it.";
      }
      if (conversation !== undefined) {
        conversation.delegating += 1;
        restartIdle(conversation);
        flush(deviceId, conversation);
      }
      parts.log(timed("handing a task to the agent…"));
      try {
        const result = await parts.delegate(task);
        if (parts.showTranscripts) parts.log(timed("the agent answered"));
        return result;
      } finally {
        if (conversation !== undefined) {
          conversation.delegating -= 1;
          restartIdle(conversation);
        }
      }
    };

    parts.log(`heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`);
    const session = parts.conversation.start(parts.profile(), delegate);
    const limit = setTimeout(() => void session.close(), maxMs);
    limit.unref?.();
    const current: Conversation = {
      session,
      idle: undefined,
      limit,
      delegating: 0,
      asking: 0,
      answeredAt: undefined,
      speaker: undefined,
      line: "",
    };
    conversation = current;
    conversations.set(deviceId, current);
    parts.log(`conversation started on ${parts.nameOf(deviceId)}`);
    restartIdle(current);

    let replied = false;
    const stopTranscripts = session.onTranscript((update) => {
      if (update.speaker === "assistant" && !replied) {
        replied = true;
        if (parts.showTranscripts) parts.log(timed("Varys starts replying"));
      }
      if (update.speaker !== current.speaker) {
        flush(deviceId, current);
        current.speaker = update.speaker;
      }
      current.line += update.text;
      restartIdle(current);
    });

    parts.speakers.play(deviceId, session.audio).catch((error: unknown) => {
      parts.log(
        `could not play the conversation on ${parts.nameOf(deviceId)}: ${(error as Error).message}`,
      );
      void session.close();
    });

    void session.ended.then(() => {
      stopTranscripts();
      flush(deviceId, current);
      clearTimeout(current.idle);
      clearTimeout(current.limit);
      if (conversations.get(deviceId) === current) {
        conversations.delete(deviceId);
      }
      parts.log(`conversation ended (${session.endReason ?? "closed"})`);
    });
  }

  const stopWaking = parts.wakeWord.onWake((wake) => {
    const busy = conversations.has(wake.deviceId) || parts.speaking?.isSpeaking(wake.deviceId);
    if (watched.has(wake.deviceId) && !busy) {
      open(wake.deviceId);
    }
  });

  /** Resolves once the conversation has started and finished saying it. */
  const playedOut = async (deviceId: string, wasSpeaking: boolean) => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, pollMs));
    const speaking = () => parts.speaking?.isSpeaking(deviceId) === true;
    let waited = 0;
    // A reply already playing finishes first; the message follows it.
    if (wasSpeaking) {
      while (speaking() && waited < maxSayMs) {
        await pause();
        waited += pollMs;
      }
    }
    for (let started = 0; !speaking() && started < startWaitMs; started += pollMs) await pause();
    // Short gaps between sentences don't count as done.
    for (let quiet = 0; quiet < quietMs && waited < maxSayMs; waited += pollMs) {
      await pause();
      quiet = speaking() ? 0 : quiet + pollMs;
    }
  };

  /**
   * The user's answer to a question just told to the conversation: what they say once Varys
   * starts saying it, until Varys replies or they pause. "" if the conversation ends or the
   * signal aborts first.
   */
  const nextAnswer = (conversation: Conversation, signal: AbortSignal) => {
    let cancel = () => {};
    const text = new Promise<string>((resolve) => {
      let heard = "";
      // Words from before the question are about something else.
      let asked = false;
      let pause: NodeJS.Timeout | undefined;
      // If the model never says it, take what comes after it should have.
      const started = setTimeout(() => {
        asked = true;
      }, startWaitMs);
      const done = () => {
        clearTimeout(pause);
        clearTimeout(started);
        stop();
        signal.removeEventListener("abort", done);
        resolve(heard.trim());
      };
      const stop = conversation.session.onTranscript((update) => {
        if (update.speaker === "assistant") {
          if (heard.trim() !== "") done();
          else asked = true;
          return;
        }
        if (!asked) return;
        heard += update.text;
        clearTimeout(pause);
        pause = setTimeout(done, answerPauseMs);
      });
      cancel = done;
      signal.addEventListener("abort", done, { once: true });
      void conversation.session.ended.then(done);
    });
    return { text, cancel: () => cancel() };
  };

  return {
    label: "live conversation",
    reset() {
      for (const conversation of conversations.values()) {
        void conversation.session.close();
      }
    },
    say(deviceId, text) {
      const conversation = conversations.get(deviceId);
      const wasSpeaking = parts.speaking?.isSpeaking(deviceId) === true;
      if (conversation?.session.tell?.(text) !== true) return undefined;
      restartIdle(conversation);
      return playedOut(deviceId, wasSpeaking);
    },
    ask(deviceId, question, signal) {
      const conversation = conversations.get(deviceId);
      if (conversation === undefined || signal.aborted) return undefined;
      // Listening starts before the question is said, so a quick "yes" isn't missed.
      const answer = nextAnswer(conversation, signal);
      // Said by the conversation's own voice, so the model knows what the answer is about.
      if (conversation.session.tell?.(question) !== true) {
        answer.cancel();
        return undefined;
      }
      conversation.delegating += 1;
      conversation.asking += 1;
      restartIdle(conversation);
      return answer.text.finally(() => {
        conversation.delegating -= 1;
        conversation.asking -= 1;
        conversation.answeredAt = now();
        restartIdle(conversation);
      });
    },
    watch(deviceId): Unsubscribe {
      watched.add(deviceId);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        // An agent is waiting for an answer here; that answer isn't meant for the conversation.
        if (parts.paused?.(deviceId) === true) {
          return;
        }
        const conversation = conversations.get(deviceId);
        if (conversation === undefined) {
          parts.wakeWord.accept(deviceId, audio);
        } else {
          conversation.session.sendAudio(audio);
        }
      });
      return () => {
        watched.delete(deviceId);
        stopAudio();
        parts.wakeWord.forget(deviceId);
        void conversations.get(deviceId)?.session.close();
      };
    },
    close() {
      stopWaking();
      for (const conversation of conversations.values()) {
        void conversation.session.close();
      }
    },
  };
}
