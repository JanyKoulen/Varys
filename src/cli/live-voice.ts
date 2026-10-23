import type { Unsubscribe } from "../core/event-bus.js";
import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  AudioStream,
  HandOff,
  HandOffResult,
  Pcm16Mono16k,
  VoiceProfile,
  WakeWord,
} from "../core/providers.js";
import { traceBlock } from "../core/trace.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Speech } from "../voice/speech.js";
import type { DeviceListener } from "./app.js";
import { type Conductor, createConductor } from "./conductor.js";
import { type Routed, type RouteState, stoppedReply } from "./conversation-router.js";

export interface LiveTranscript {
  speaker: "user" | "assistant";
  text: string;
}

/**
 * The voice of one conversation: GPT-Live, which replies at once, or without an OpenAI key,
 * speech-to-text that hands on each thing the user says.
 */
export interface LiveVoiceSession {
  sendAudio(samples: Pcm16Mono16k): void;
  /** The live voice's own speech, played on the device while the conversation is open. */
  readonly audio?: AudioStream;
  onTranscript(handler: (update: LiveTranscript) => void): () => void;
  readonly ended: Promise<void>;
  readonly endReason: string | undefined;
  /** Has the live voice say something, e.g. an agent's question. */
  tell?(text: string): boolean;
  /** Background the live voice keeps but doesn't say, e.g. what Claude just told the user. */
  inform?(text: string): boolean;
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
  conversation: {
    start(profile: VoiceProfile, handOff: HandOff, deviceId: string): LiveVoiceSession;
  };
  profile: () => VoiceProfile;
  /** Decides where the user's words go: Varys's own reply, an open session, or Claude. */
  route: (words: string, state: RouteState) => Promise<Routed>;
  /**
   * Starts saying Claude's words on the device in Varys's one voice, sentence by sentence as
   * they are written, in turn with everything else said there.
   */
  startSpeech: (deviceId: string) => Speech;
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

/** Claude working on something the user asked, and saying its answer. */
interface Task {
  controller: AbortController;
  speech: Speech;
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
  /** Hand-offs and tasks in progress; the conversation stays open while there are any. */
  delegating: number;
  tasks: Set<Task>;
  speaker: LiveTranscript["speaker"] | undefined;
  line: string;
  /** Logs what Varys said once it pauses, so the log shows when it was said. */
  saidPause: NodeJS.Timeout | undefined;
}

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

/** What the live voice is told when Claude answers out loud itself. */
const claudeAnswers: HandOffResult = {
  say: "",
  context: "Claude is answering out loud itself, in your voice. Say nothing until it is done.",
};

/**
 * "Hey Varys" opens a conversation on the device that heard it. The live voice replies at once
 * and hands on what the user says; Varys decides where it goes. Varys's own replies ("Okay,
 * told the game.") are said word for word by the live voice, and Claude's answers are spoken
 * as Claude writes them, in the same voice, while the live voice keeps quiet and only gets them
 * as background. The conversation closes once nobody has said anything for a while and nothing
 * is being worked on, or when the model ends it.
 */
export function createLiveVoice(parts: LiveVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const maxMs = parts.maxMs ?? 10 * 60_000;
  const now = parts.now ?? Date.now;
  const conductor = parts.conductor ?? createConductor();
  const userName = () => parts.profile().userName;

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
    }
    conversation.line = "";
  }

  /** Once Varys has confirmed it, ends the conversation and forgets Claude's context. */
  async function freshStart(deviceId: string): Promise<void> {
    await playedOut(deviceId, false);
    parts.onStartFresh?.();
  }

  /**
   * Starts the quiet timer again, once Varys has `answered` or while it is `busy` handing
   * something on. The user speaking (`heard`) restarts it too, so a long request with pauses
   * isn't cut off, but only for so long without Varys answering: the microphone also hears
   * music, TV and other people, which Varys stays quiet for, and which Claude may be handed
   * and say nothing to.
   */
  function restartIdle(
    conversation: Conversation,
    why: "answered" | "heard" | "busy" = "answered",
  ): void {
    let wait = parts.idleMs;
    if (why === "answered") {
      conversation.answeredAt = now();
    } else {
      const latest = conversation.answeredAt + parts.idleMs + unansweredMs;
      if (why === "heard" && latest - now() <= 0) return;
      wait = Math.max(0, Math.min(wait, latest - now()));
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

  /** Stops Claude's work in progress and whatever it is saying. */
  function stopTasks(conversation: Conversation): void {
    for (const task of conversation.tasks) {
      task.controller.abort();
      task.speech.stop();
    }
  }

  /** Runs Claude on the user's words and says its answer as it is written. */
  async function answer(
    deviceId: string,
    conversation: Conversation,
    run: Extract<Routed, { answer: unknown }>["answer"],
    timed: (line: string) => string,
  ): Promise<void> {
    const task: Task = { controller: new AbortController(), speech: parts.startSpeech(deviceId) };
    conversation.tasks.add(task);
    conversation.delegating += 1;
    restartIdle(conversation, "busy");
    const working = conductor.enter(deviceId, "working");
    parts.log("handing it to Claude…");
    const { speech, controller } = task;
    try {
      const text = await run((piece) => {
        if (speech.said() === "" && piece.trim() !== "") detail(timed("Claude's first words"));
        speech.write(piece);
      }, controller.signal);
      if (controller.signal.aborted) speech.stop();
      else speech.end(text.trim());
    } catch (error) {
      parts.log(`Claude failed: ${(error as Error).message}`);
      speech.end(speech.said() === "" ? "Sorry, something went wrong there." : undefined);
    } finally {
      working();
    }
    await speech.done;
    conversation.tasks.delete(task);
    const said = speech.said();
    if (said === "") {
      detail(timed("Claude had nothing to say"));
    } else {
      conversation.lastSaidAt = now();
      // Only background: the user has already heard it, in Claude's own words.
      conversation.session.inform?.(`Claude just told ${userName()}, out loud: "${said}"`);
    }
    conversation.delegating -= 1;
    restartIdle(conversation, said === "" ? "busy" : "answered");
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
    const handOff: HandOff = async (heard) => {
      // While an agent's question is open, the model may hand on its answer as well; that
      // agent already has it.
      if (conductor.state(deviceId) === "asking") {
        detail(timed("kept the answer from going anywhere else"));
        return {
          say: "",
          context:
            "That was the answer to the agent's question, and the agent already has it. Say nothing about it.",
        };
      }
      const words = heard.trim();
      if (conversation === undefined || words === "") return { say: "" };
      const current = conversation;
      flush(deviceId, current);
      detail(traceBlock(timed("the user's words, as handed on:"), words));
      if (parts.onStartFresh !== undefined && startFresh.test(words)) {
        void freshStart(deviceId);
        return { say: "Okay, starting fresh." };
      }
      current.delegating += 1;
      restartIdle(current, "busy");
      let answered = false;
      try {
        const routed = await parts.route(words, { working: current.tasks.size > 0, deviceId });
        if ("stop" in routed) {
          stopTasks(current);
          parts.log("stopped Claude's task, as the user asked");
          answered = true;
          return { say: stoppedReply };
        }
        if ("say" in routed) {
          detail(timed(routed.say === "" ? "nothing to say back" : `Varys replies: ${routed.say}`));
          answered = routed.say !== "";
          return routed;
        }
        void answer(deviceId, current, routed.answer, timed);
        return claudeAnswers;
      } catch (error) {
        parts.log(`could not hand that on: ${(error as Error).message}`);
        answered = true;
        return { say: "Sorry, something went wrong there." };
      } finally {
        current.delegating -= 1;
        restartIdle(current, answered ? "answered" : "busy");
      }
    };

    parts.log(`heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`, { kind: "heard" });
    const session = parts.conversation.start(parts.profile(), handOff, deviceId);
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
      tasks: new Set(),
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
      restartIdle(current, update.speaker === "user" ? "heard" : "answered");
    });

    if (session.audio !== undefined) {
      parts.speakers.play(deviceId, session.audio).catch((error: unknown) => {
        parts.log(
          `could not play the conversation on ${parts.nameOf(deviceId)}: ${(error as Error).message}`,
        );
        void session.close();
      });
    }

    void session.ended.then(() => {
      stopTranscripts();
      stopTasks(current);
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
    if (watched.has(wake.deviceId) && !busy && !conversations.has(wake.deviceId)) {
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
    label: "conversation",
    reset() {
      for (const conversation of conversations.values()) {
        closeBecause(conversation, "the user asked to start fresh");
      }
    },
    inform(deviceId, text) {
      conversations
        .get(deviceId)
        ?.session.inform?.(`Varys just said to ${userName()}, out loud: "${text}"`);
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
        } else if (conversation.tasks.size === 0 || parts.speaking?.isSpeaking(deviceId) !== true) {
          // While Claude's answer plays, the live voice doesn't hear it and answer it too.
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
