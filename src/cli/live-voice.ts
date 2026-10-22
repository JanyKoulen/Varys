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
import { traceBlock } from "../core/trace.js";
import type { ActivityDetail } from "../server/activity.js";
import type { DeviceListener } from "./app.js";
import { type Conductor, createConductor } from "./conductor.js";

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
  log: (line: string, detail?: ActivityDetail) => void;
  nameOf: (deviceId: string) => string;
  showTranscripts: boolean;
  /** Gets the detail `log` leaves out while transcripts aren't shown, for the trace file. */
  trace?: (line: string) => void;
  idleMs: number;
  /** Decides where each device's microphone goes; shared with the app's speech queue. */
  conductor?: Conductor;
  /** Hard limit on one conversation, since a live session costs money while it is open. */
  maxMs?: number;
  /** The user asked to start fresh, e.g. "clear the cache". Called once Varys confirmed it. */
  onStartFresh?: () => void;
  /** Called when a conversation opens, before the user has said what they want. */
  onOpen?: (deviceId: string) => void;
  /** Called once a conversation has ended, e.g. after a quiet spell. */
  onClose?: (deviceId: string) => void;
  /** Played the moment the wake word is heard, so the user knows to talk. */
  chime?: AudioChunk;
  now?: () => number;
}

interface Conversation {
  session: LiveVoiceSession;
  /** Why Varys closed it, for the log. Undefined if the model or the connection ended it. */
  closedBecause: string | undefined;
  lastSaidAt: number | undefined;
  lastHeardAt: number | undefined;
  /** When Varys last spoke or worked for the user: what was heard after it is unanswered. */
  answeredAt: number;
  idle: NodeJS.Timeout | undefined;
  limit: NodeJS.Timeout;
  delegating: number;
  speaker: LiveTranscript["speaker"] | undefined;
  line: string;
  /** Logs what Varys said once it pauses, so the log shows when it was said. */
  saidPause: NodeJS.Timeout | undefined;
}

/**
 * "Hey Varys" opens a GPT-Live conversation on the device that heard it. While it is open, that
 * microphone streams to the session and the session's voice plays on the device's speaker.
 * Tasks are handed to the coding agent through `delegate`. The conversation closes once Varys
 * has said nothing for a while and the agent isn't working, or when the model ends it.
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
/**
 * How long past the quiet time the user's speech can hold a conversation open while Varys
 * doesn't answer it, e.g. a song playing in the room.
 */
const unansweredMs = 60_000;
/** Varys's words are logged once it has paused this long. */
const saidPauseMs = 1500;

/** "Start fresh", "clear the cache", "new conversation", "forget this conversation". */
export const startFresh =
  /\b(start (fresh|over|again from scratch)|clear (the |your )?(cache|context|conversation)|(start a |a )?new conversation|forget (this|the|our) conversation|reset (the |this )?conversation)\b/i;

export function createLiveVoice(parts: LiveVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const maxMs = parts.maxMs ?? 10 * 60_000;
  const now = parts.now ?? Date.now;
  const conductor = parts.conductor ?? createConductor();

  /** In the log with transcripts shown, otherwise only in the trace. */
  const detail = (line: string, extra?: ActivityDetail) => {
    if (parts.showTranscripts) parts.log(line, extra);
    else parts.trace?.(line);
  };

  const closeBecause = (conversation: Conversation, reason: string) => {
    conversation.closedBecause ??= reason;
    void conversation.session.close();
  };

  function flush(deviceId: string, conversation: Conversation): void {
    const text = conversation.line.trim();
    if (text !== "") {
      if (conversation.speaker === "assistant") {
        parts.log(`Varys: "${text}"`, { kind: "said" });
      } else {
        detail(`${parts.nameOf(deviceId)} heard: "${text}"`, { kind: "heard" });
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

  /**
   * Starts the quiet timer again. The user speaking restarts it too, so a long request with
   * pauses isn't cut off, but only for so long without Varys answering: the microphone also
   * hears music, TV and other people, which Varys stays quiet for.
   */
  function restartIdle(conversation: Conversation, userSpoke = false): void {
    let wait = parts.idleMs;
    if (userSpoke) {
      const latest = conversation.answeredAt + parts.idleMs + unansweredMs;
      if (latest - now() <= 0) return;
      wait = Math.min(wait, latest - now());
    } else {
      conversation.answeredAt = now();
    }
    clearTimeout(conversation.idle);
    conversation.idle = undefined;
    if (conversation.delegating > 0) {
      return;
    }
    conversation.idle = setTimeout(() => {
      const heard = conversation.lastHeardAt;
      closeBecause(
        conversation,
        heard !== undefined && now() - heard < parts.idleMs
          ? `Varys didn't answer what it heard for ${Math.round((now() - conversation.answeredAt) / 1000)}s, so it was likely music, TV or other people`
          : `nobody spoke for ${Math.round(parts.idleMs / 1000)}s`,
      );
    }, wait);
    conversation.idle.unref?.();
  }

  function open(deviceId: string): void {
    const wokeAt = now();
    /** With transcripts shown, times each step from the wake word, to see where time goes. */
    const timed = (line: string) => `+${((now() - wokeAt) / 1000).toFixed(1)}s ${line}`;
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
      // While an agent's question is open, the model may hand on its answer as a new task;
      // that agent already has it.
      if (conductor.state(deviceId) === "asking") {
        detail(timed("kept the answer from becoming a new task"));
        return "That was the answer to the agent's question, and the agent already has it. Don't say anything about it.";
      }
      if (conversation !== undefined) {
        conversation.delegating += 1;
        restartIdle(conversation);
        flush(deviceId, conversation);
      }
      const working = conductor.enter(deviceId, "working");
      parts.log(
        parts.showTranscripts
          ? timed("handing a task to the agent…")
          : "handing a task to the agent…",
      );
      detail(traceBlock(timed("the task, as the live model handed it over:"), task));
      try {
        const result = await parts.delegate(task);
        detail(traceBlock(timed("the agent answered, for the live model to say:"), result));
        return result;
      } finally {
        working();
        if (conversation !== undefined) {
          conversation.delegating -= 1;
          restartIdle(conversation);
        }
      }
    };

    parts.log(`heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`, { kind: "heard" });
    const session = parts.conversation.start(parts.profile(), delegate);
    const limit = setTimeout(
      () => closeBecause(current, `it reached the ${Math.round(maxMs / 60_000)} minute limit`),
      maxMs,
    );
    limit.unref?.();
    const current: Conversation = {
      session,
      closedBecause: undefined,
      lastSaidAt: undefined,
      lastHeardAt: undefined,
      answeredAt: now(),
      idle: undefined,
      limit,
      delegating: 0,
      speaker: undefined,
      line: "",
      saidPause: undefined,
    };
    conversation = current;
    conversations.set(deviceId, current);
    const talking = conductor.enter(deviceId, "talking");
    parts.log(`conversation started on ${parts.nameOf(deviceId)}`);
    restartIdle(current);

    let replied = false;
    const stopTranscripts = session.onTranscript((update) => {
      if (update.speaker === "assistant" && !replied) {
        replied = true;
        detail(timed("Varys starts replying"));
      }
      if (update.speaker !== current.speaker) {
        flush(deviceId, current);
        if (update.speaker === "user" && parts.speaking?.isSpeaking(deviceId) === true) {
          detail(timed("the user talked over Varys"));
        }
        current.speaker = update.speaker;
      }
      clearTimeout(current.saidPause);
      if (update.speaker === "user") {
        current.lastHeardAt = now();
      } else {
        current.lastSaidAt = now();
        current.saidPause = setTimeout(() => flush(deviceId, current), saidPauseMs);
        current.saidPause.unref?.();
      }
      current.line += update.text;
      restartIdle(current, update.speaker === "user");
    });

    parts.speakers.play(deviceId, session.audio).catch((error: unknown) => {
      parts.log(
        `could not play the conversation on ${parts.nameOf(deviceId)}: ${(error as Error).message}`,
      );
      void session.close();
    });

    void session.ended.then(() => {
      stopTranscripts();
      clearTimeout(current.saidPause);
      flush(deviceId, current);
      clearTimeout(current.idle);
      clearTimeout(current.limit);
      if (conversations.get(deviceId) === current) {
        conversations.delete(deviceId);
      }
      talking();
      parts.log(`conversation ended (${endedBecause(current)})`);
      parts.onClose?.(deviceId);
    });
  }

  /** Why a conversation ended, and when each side last spoke, so a close mid-request shows. */
  const endedBecause = (conversation: Conversation) => {
    const reason = conversation.closedBecause ?? conversation.session.endReason ?? "closed";
    const ago = (at: number | undefined) =>
      at === undefined ? "never" : `${Math.round((now() - at) / 1000)}s ago`;
    return `${reason}; Varys last spoke ${ago(conversation.lastSaidAt)}, the user ${ago(conversation.lastHeardAt)}`;
  };

  const stopWaking = parts.wakeWord.onWake((wake) => {
    const busy =
      conductor.state(wake.deviceId) !== "idle" || parts.speaking?.isSpeaking(wake.deviceId);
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
        closeBecause(conversation, "the user asked to start fresh");
      }
    },
    say(deviceId, text) {
      const conversation = conversations.get(deviceId);
      if (conversation?.session.tell === undefined) return undefined;
      // A conversation that is still connecting says it once it can, so a routine's news
      // doesn't play in a second voice over it.
      return (async () => {
        for (let waited = 0; conversations.get(deviceId) === conversation; waited += pollMs) {
          const wasSpeaking = parts.speaking?.isSpeaking(deviceId) === true;
          if (conversation.session.tell?.(text) === true) {
            restartIdle(conversation);
            await playedOut(deviceId, wasSpeaking);
            return true;
          }
          if (waited >= startWaitMs) break;
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
        return false;
      })();
    },
    ask(deviceId, question, signal) {
      const conversation = conversations.get(deviceId);
      if (conversation?.session.tell === undefined || signal.aborted) return undefined;
      conversation.delegating += 1;
      const asking = conductor.enter(deviceId, "asking");
      restartIdle(conversation);
      const speaking = () => parts.speaking?.isSpeaking(deviceId) === true;
      return (async () => {
        // Varys finishes what it is saying first, so words said meanwhile aren't the answer.
        // A conversation that is still connecting asks once it can.
        for (let waited = 0; ; waited += pollMs) {
          if (conversations.get(deviceId) !== conversation || signal.aborted) return "";
          if (!speaking()) {
            // Listening starts before the question is said, so a quick "yes" isn't missed.
            const answer = nextAnswer(conversation, signal);
            // Said by the conversation's own voice, so the model knows what the answer is about.
            if (conversation.session.tell?.(question) === true) return answer.text;
            answer.cancel();
            // Not connected after all; the question is asked another way.
            if (waited >= startWaitMs) return undefined;
          } else if (waited >= maxSayMs) {
            return undefined;
          }
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      })().finally(() => {
        conversation.delegating -= 1;
        // Shortly after, a hand-off is still the model passing on that answer.
        asking(answerEchoMs);
        restartIdle(conversation);
      });
    },
    watch(deviceId): Unsubscribe {
      watched.add(deviceId);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        // An agent is hearing its answer here; that answer isn't meant for the conversation.
        if (conductor.mic(deviceId) === "answer") {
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
        const conversation = conversations.get(deviceId);
        if (conversation !== undefined) closeBecause(conversation, "the device disconnected");
      };
    },
    close() {
      stopWaking();
      for (const conversation of conversations.values()) {
        closeBecause(conversation, "Varys is stopping");
      }
    },
  };
}
