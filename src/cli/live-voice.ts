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
import {
  createHearing,
  type Ears,
  type Hearing,
  joinAudio,
  type Utterance,
} from "../voice/attention.js";
import type { Speech } from "../voice/speech.js";
import type { DeviceListener } from "./app.js";
import { parseApproval } from "./approve.js";
import { forVarys, saysGoodbye } from "./attention.js";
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
  /**
   * Words the user said just before the conversation opened, for a voice that hears words
   * rather than audio. A voice without it is sent the audio instead.
   */
  hear?(words: string): void;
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
  /** Turns speech heard outside a conversation into words, to tell whether it was for Varys. */
  transcribe?: (audio: Pcm16Mono16k) => Promise<string>;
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
  /** Played softly when Varys closes a conversation, so the user knows it stopped listening. */
  closingTone?: AudioChunk;
  now?: () => number;
}

/** Claude working on something the user asked, and saying its answer. */
interface Task {
  controller: AbortController;
  speech: Speech;
}

/** One thing the user said in a conversation, until Varys has dealt with it. */
interface Turn {
  text: string;
  startedAt: number;
  /** The live voice replied to it. */
  replied: boolean;
  /** The live voice handed it on to Varys. */
  handedOn: boolean;
  /** The user paused; more words after the pause still belong to it while it is unanswered. */
  paused: boolean;
  settle: NodeJS.Timeout | undefined;
}

interface Conversation {
  deviceId: string;
  session: LiveVoiceSession;
  /** How long it stays open after Varys last answered; shorter while asking "Was that for me?". */
  quietMs: number;
  /** Words Varys asked "Was that for me?" about, until the user says. */
  pending: string | undefined;
  /** Why it is closing once Varys and Claude are done, if it is. */
  closing: string | undefined;
  /** Varys closed it itself, so the closing tone plays. */
  softClose: boolean;
  /** The user talked over Claude's answer: their words go to the live voice. */
  bargedIn: boolean;
  /** When the user last talked over Claude's answer and stopped it. */
  stoppedAt: number | undefined;
  turn: Turn | undefined;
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
/** Speech has finished once the device has been quiet this long. */
const doneQuietMs = 700;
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
/** The user's turn is over once they have paused this long. */
const turnPauseMs = 1500;
/** How long after the user's turn the live voice has to reply or hand it on. */
const replyWaitMs = 3500;
/**
 * Close speech for this long over Claude's answer stops it at once. Anything shorter is
 * checked once said: "stop" stops it, "okay, great" lets it go on.
 */
const bargeInMs = 700;
/** "Stop" this soon after the user talked over Claude means the answer they just stopped. */
const stopWindowMs = 10_000;
/** Short words said over Varys that stop it. */
const stopWords =
  /^(?:(?:no|oh|okay|ok)\W+)*(stop|wait|hold on|pause|enough|cancel|quiet|be quiet|shut up|shush|sorry)\b/i;
/** How long Varys waits for an answer to "Was that for me?". */
const confirmMs = 10_000;
/** Speech heard this soon after a conversation closed is likely more of it. */
const afterConversationMs = 120_000;
/** Far sound outside a conversation is traced at most this often per device, in one line. */
const farTraceMs = 60_000;
const wasThatForMe = "Was that for me?";
const saidGoodbye = "the user said goodbye";
/** Said over Varys without wanting it to stop. */
const acknowledgement =
  /^(?:(?:okay|ok|great|good|nice|cool|right|yeah|yes|yep|sure|mm+|m+hm+|uh huh|aha|thanks|thank you|perfect|got it|i see|alright|wow)\W*)+$/i;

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
 * as background. Once open, the conversation needs no wake word: it closes after a quiet spell
 * with nothing being worked on, when the user says goodbye, when the camera sees them leave, or
 * when the model ends it.
 *
 * With `ears`, Varys also pays attention without the wake word: clear speech close to a device
 * that sounds like it was meant for Varys opens a conversation, and when Varys can't tell, it
 * asks "Was that for me?". Talking over Claude's answer stops it. Whatever Varys hears and
 * doesn't answer is traced with the reason.
 */
export function createLiveVoice(parts: LiveVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const hearings = new Map<string, Hearing>();
  /** Devices whose speech is being checked, one utterance at a time. */
  const noticing = new Set<string>();
  const closedAt = new Map<string, number>();
  const far = new Map<string, { count: number; tracedAt: number }>();
  const maxMs = parts.maxMs ?? 10 * 60_000;
  const now = parts.now ?? Date.now;
  const conductor = parts.conductor ?? createConductor();
  const userName = () => parts.profile().userName;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const speakingOn = (deviceId: string) => parts.speaking?.isSpeaking(deviceId) === true;

  /** In the log with transcripts shown, otherwise only in the trace. */
  const detail = (line: string, extra?: ActivityDetail) => {
    if (parts.showTranscripts) parts.log(line, extra);
    else parts.trace?.(line);
  };

  const closeBecause = (conversation: Conversation, reason: string) => {
    conversation.closedBecause ??= reason;
    void conversation.session.close();
  };

  /** Closes it with the closing tone, since Varys decided the user is done. */
  const closeSoftly = (conversation: Conversation, reason: string) => {
    if (conversation.closedBecause === undefined) conversation.softClose = true;
    closeBecause(conversation, reason);
  };

  /**
   * Closes once Varys has finished what it is saying and Claude what it is doing, e.g. after
   * "thanks Varys" or once the user left. A new request in the meantime keeps it open.
   */
  async function closeWhenDone(conversation: Conversation, reason: string): Promise<void> {
    if (conversation.closing !== undefined) return;
    conversation.closing = reason;
    const { deviceId } = conversation;
    await playedOut(deviceId, speakingOn(deviceId));
    while (conversation.tasks.size > 0 && conversation.closing === reason) await pause(pollMs);
    if (conversation.closing === reason) closeSoftly(conversation, reason);
  }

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
    const quietMs = conversation.quietMs;
    let wait = quietMs;
    if (why === "answered") {
      conversation.answeredAt = now();
    } else {
      const latest = conversation.answeredAt + quietMs + unansweredMs;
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
      if (conversation.pending !== undefined) {
        closeSoftly(conversation, `nobody answered "${wasThatForMe}"`);
        return;
      }
      closeSoftly(
        conversation,
        heard !== undefined && now() - heard < quietMs
          ? `Varys didn't answer what it heard for ${Math.round((now() - conversation.answeredAt) / 1000)}s, so it was likely music, TV or other people`
          : `nobody spoke for ${Math.round(quietMs / 1000)}s`,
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
      const cut = speech.stopped && !controller.signal.aborted ? " (the user cut it short)" : "";
      conversation.session.inform?.(`Claude just told ${userName()}, out loud${cut}: "${said}"`);
    }
    conversation.delegating -= 1;
    restartIdle(conversation, said === "" ? "busy" : "answered");
  }

  /**
   * Asks "Was that for me?" about words heard without the wake word. The answer comes back as
   * the next hand-off: yes passes the words on, no closes the conversation.
   */
  function confirm(conversation: Conversation, words: string, opened = false): void {
    conversation.pending = words;
    if (opened) {
      // Opened just to ask: without an answer, it closes soon.
      conversation.quietMs = confirmMs;
      restartIdle(conversation);
    } else {
      // In a conversation, an unanswered question is let go, and the conversation goes on.
      setTimeout(() => {
        if (conversation.pending === words) conversation.pending = undefined;
      }, confirmMs).unref?.();
    }
    const { deviceId, session } = conversation;
    detail(`asking "${wasThatForMe}" on ${parts.nameOf(deviceId)}`);
    if (session.tell === undefined) {
      parts.startSpeech(deviceId).end(wasThatForMe);
      return;
    }
    const context = `${userName()} just said "${words}" near you, without saying your name. You are asking whether it was meant for you. If they say yes, hand it on; if not, just say okay.`;
    void (async () => {
      // A conversation that is still connecting asks once it can.
      for (let waited = 0; waited < startWaitMs; waited += pollMs) {
        if (conversations.get(deviceId) !== conversation) return;
        if (session.inform?.(context) === true && session.tell?.(wasThatForMe) === true) return;
        await pause(pollMs);
      }
    })();
  }

  /** Decides what to do with what the user said, once the live voice has handed it on. */
  async function handle(
    deviceId: string,
    current: Conversation,
    heard: string,
    timed: (line: string) => string,
  ): Promise<HandOffResult> {
    let words = heard;
    if (current.pending !== undefined) {
      const asked = current.pending;
      current.pending = undefined;
      current.quietMs = parts.quietMs;
      // The live voice may pass on more than the answer, e.g. words it let pass before.
      const reply = parseApproval(current.turn?.text ?? words);
      if (reply === "deny") {
        detail(timed("the user said it wasn't for Varys"));
        void closeWhenDone(current, "the user said it wasn't for Varys");
        return { say: "Okay." };
      }
      if (reply === "allow") {
        detail(timed("the user said it was for Varys"));
        words = asked;
      }
    }
    if (saysGoodbye(words)) {
      void closeWhenDone(current, saidGoodbye);
      return { say: "Okay, talk soon." };
    }
    // Something new to do after "that's all": the user isn't done after all.
    if (current.closing === saidGoodbye) current.closing = undefined;
    if (parts.onStartFresh !== undefined && startFresh.test(words)) {
      void freshStart(deviceId);
      return { say: "Okay, starting fresh." };
    }
    // "Stop" said over Claude's answer: the answer already stopped, and the task stops too.
    const stopped = current.stoppedAt;
    if (stopped !== undefined && now() - stopped < stopWindowMs && stopWords.test(words)) {
      current.stoppedAt = undefined;
      stopTasks(current);
      parts.log("stopped Claude's answer, as the user asked");
      return { say: stoppedReply };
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
  }

  /**
   * What the user said and the live voice neither answered nor handed on. Speech close to the
   * device that sounds like it was for Varys is dealt with anyway, or Varys asks; the rest is
   * traced with the reason, so nothing is heard and silently dropped.
   */
  async function unanswered(
    current: Conversation,
    turn: Turn,
    timed: (line: string) => string,
  ): Promise<void> {
    const { deviceId } = current;
    const words = turn.text.trim();
    if (words === "" || conversations.get(deviceId) !== current) return;
    const stayQuiet = (why: string) => detail(timed(`stayed quiet about "${words}": ${why}`));
    if (conductor.state(deviceId) === "asking") {
      stayQuiet("it was the answer to a question, and went to whoever asked");
      return;
    }
    const lastClose = hearings.get(deviceId)?.lastCloseAt();
    const hearing = parts.ears !== undefined;
    // The words reach the live voice's transcript a moment after they were heard.
    if (hearing && (lastClose === undefined || lastClose < turn.startedAt - 4000)) {
      stayQuiet("it sounded far away, like a TV, music or someone else");
      return;
    }
    const decided = forVarys(words, { busyRoom: false, recentlyTalked: false });
    if (decided.verdict === "no") {
      stayQuiet(decided.reason);
      return;
    }
    if (decided.verdict === "unsure") {
      detail(timed(`the live voice didn't answer "${words}", and ${decided.reason}`));
      confirm(current, words);
      return;
    }
    detail(timed(`the live voice didn't answer "${words}", but ${decided.reason}`));
    const result = await handle(deviceId, current, words, timed);
    if (result.say !== "") current.session.tell?.(result.say);
  }

  /**
   * The user paused: decides whether they said goodbye, and gives the live voice a moment to
   * reply before Varys deals with what it left unanswered. Words after the pause join the turn
   * while it is unanswered, so a request with pauses is taken whole.
   */
  function endTurn(current: Conversation, turn: Turn, timed: (line: string) => string): void {
    turn.paused = true;
    if (!turn.handedOn && current.pending === undefined && saysGoodbye(turn.text)) {
      void closeWhenDone(current, saidGoodbye);
      return;
    }
    turn.settle = setTimeout(() => {
      if (current.turn === turn) current.turn = undefined;
      if (turn.handedOn) return;
      if (current.pending !== undefined && parseApproval(turn.text) !== "unclear") {
        // The live voice heard the answer to "Was that for me?" without handing it on.
        void handle(current.deviceId, current, turn.text.trim(), timed).then((result) => {
          if (result.say !== "" && !turn.replied) current.session.tell?.(result.say);
        });
        return;
      }
      if (!turn.replied) void unanswered(current, turn, timed);
    }, replyWaitMs);
    turn.settle.unref?.();
  }

  /**
   * Opens a conversation on the device. `from` is speech heard without the wake word: passed
   * on as if heard in the conversation, or, with `confirm`, asked about first.
   */
  function open(
    deviceId: string,
    from?: { words: string; audio: Pcm16Mono16k[]; confirm?: boolean },
  ): void {
    const wokeAt = now();
    /** With transcripts shown, times each step from the wake word, to see where time goes. */
    const timed = (line: string) => `+${((now() - wokeAt) / 1000).toFixed(1)}s ${line}`;
    if (parts.chime !== undefined && from === undefined) {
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
        if (conversation?.turn !== undefined) conversation.turn.handedOn = true;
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
      if (current.turn !== undefined) current.turn.handedOn = true;
      flush(deviceId, current);
      detail(traceBlock(timed("the user's words, as handed on:"), words));
      return handle(deviceId, current, words, timed);
    };

    parts.log(
      from === undefined
        ? `heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`
        : `paying attention on ${parts.nameOf(deviceId)}, without the wake word…`,
      { kind: "heard" },
    );
    const session = parts.conversation.start(parts.profile(), handOff, deviceId);
    const limit = setTimeout(
      () => closeSoftly(current, `it reached the ${Math.round(maxMs / 60_000)} minute limit`),
      maxMs,
    );
    limit.unref?.();
    const current: Conversation = {
      deviceId,
      session,
      quietMs: parts.quietMs,
      pending: undefined,
      closing: undefined,
      softClose: false,
      bargedIn: false,
      stoppedAt: undefined,
      turn: undefined,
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
        if (update.speaker === "user" && speakingOn(deviceId)) {
          detail(timed("the user talked over Varys"));
        }
        current.speaker = update.speaker;
      }
      clearTimeout(current.saidPause);
      if (update.speaker === "user") {
        current.lastHeardAt = now();
        const last = current.turn;
        const turn =
          last !== undefined && !last.replied && !last.handedOn
            ? last
            : {
                text: "",
                startedAt: now(),
                replied: false,
                handedOn: false,
                paused: false,
                settle: undefined,
              };
        current.turn = turn;
        if (turn.paused && turn.text !== "" && !/\s$/.test(turn.text)) turn.text += " ";
        turn.paused = false;
        turn.text += update.text;
        clearTimeout(turn.settle);
        turn.settle = setTimeout(() => endTurn(current, turn, timed), turnPauseMs);
        turn.settle.unref?.();
      } else {
        if (current.turn !== undefined) current.turn.replied = true;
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

    if (from?.confirm === true) {
      confirm(current, from.words, true);
    } else if (from !== undefined) {
      // The live voice hears the user's words as they said them, from a moment before.
      if (session.hear !== undefined) session.hear(from.words);
      else for (const piece of from.audio) session.sendAudio(piece);
    }

    void session.ended.then(() => {
      stopTranscripts();
      stopTasks(current);
      clearTimeout(current.saidPause);
      clearTimeout(current.turn?.settle);
      flush(deviceId, current);
      clearTimeout(current.idle);
      clearTimeout(current.limit);
      if (conversations.get(deviceId) === current) {
        conversations.delete(deviceId);
      }
      closedAt.set(deviceId, now());
      talking();
      if (current.softClose && parts.closingTone !== undefined) {
        const tone = parts.closingTone;
        parts.speakers
          .play(
            deviceId,
            (async function* () {
              yield tone;
            })(),
          )
          .catch(() => {});
      }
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

  /** Claude's answer is playing, so the live voice doesn't hear the microphone. */
  const claudeTalking = (conversation: Conversation) =>
    conversation.tasks.size > 0 && speakingOn(conversation.deviceId);

  /** Stops Claude's answer, and the live voice hears what the user said over it. */
  function bargeIn(conversation: Conversation, audio: Pcm16Mono16k[]): void {
    if (conversation.bargedIn) return;
    conversation.bargedIn = true;
    conversation.stoppedAt = now();
    for (const task of conversation.tasks) task.speech.stop();
    parts.log("the user talked over Varys, so it stopped talking");
    for (const piece of audio) conversation.session.sendAudio(piece);
  }

  /**
   * A few words said over Claude's answer, too short to stop it at once: "stop" or "wait"
   * stops it, an acknowledgement like "okay, great" lets it go on.
   */
  async function interrupted(conversation: Conversation, utterance: Utterance): Promise<void> {
    if (conversation.bargedIn || parts.transcribe === undefined) return;
    let words: string;
    try {
      words = (await parts.transcribe(joinAudio(utterance.audio))).trim();
    } catch (error) {
      parts.trace?.(`could not tell what was said over Varys: ${(error as Error).message}`);
      return;
    }
    if (words === "" || conversations.get(conversation.deviceId) !== conversation) return;
    if (stopWords.test(words) || !acknowledgement.test(words)) {
      bargeIn(conversation, utterance.audio);
      return;
    }
    detail(`stayed quiet about "${words}", said over Varys: it sounded like an acknowledgement`);
  }

  /**
   * Speech heard outside a conversation without the wake word. Close, clear speech is turned
   * into words, and Varys answers what was meant for it, asks when it can't tell, and traces
   * why it stayed quiet otherwise. Far sound is traced in one line now and then.
   */
  async function notice(deviceId: string, utterance: Utterance): Promise<void> {
    const name = parts.nameOf(deviceId);
    if (!utterance.close) {
      const seen = far.get(deviceId) ?? { count: 0, tracedAt: 0 };
      seen.count += 1;
      far.set(deviceId, seen);
      if (now() - seen.tracedAt >= farTraceMs) {
        const more = seen.count > 1 ? ` (${seen.count} times since the last note)` : "";
        parts.trace?.(`stayed quiet about sound on ${name}: ${utterance.why}${more}`);
        far.set(deviceId, { count: 0, tracedAt: now() });
      }
      return;
    }
    const stayQuiet = (why: string, words?: string) =>
      detail(
        words === undefined
          ? `stayed quiet about speech on ${name}: ${why}`
          : `stayed quiet about "${words}" on ${name}: ${why}`,
      );
    if (conductor.state(deviceId) !== "idle" || speakingOn(deviceId)) {
      stayQuiet("Varys was talking or listening for an answer there");
      return;
    }
    if (parts.transcribe === undefined) {
      stayQuiet("there is no speech-to-text to tell what was said");
      return;
    }
    if (noticing.has(deviceId)) {
      stayQuiet("Varys was still checking what was said just before");
      return;
    }
    noticing.add(deviceId);
    let words: string;
    try {
      words = (await parts.transcribe(joinAudio(utterance.audio))).trim();
    } catch (error) {
      stayQuiet(`it could not be turned into words: ${(error as Error).message}`);
      return;
    } finally {
      noticing.delete(deviceId);
    }
    // "Hey Varys" opened one meanwhile, or the device went away.
    if (conversations.has(deviceId) || !watched.has(deviceId)) return;
    const ended = closedAt.get(deviceId);
    const decided = forVarys(words, {
      busyRoom: utterance.busyRoom,
      recentlyTalked: ended !== undefined && now() - ended < afterConversationMs,
    });
    if (decided.verdict === "no") {
      stayQuiet(decided.reason, words);
      return;
    }
    detail(`heard "${words}" on ${name} without the wake word: ${decided.reason}`);
    open(deviceId, { words, audio: utterance.audio, confirm: decided.verdict === "unsure" });
  }

  const stopWaking = parts.wakeWord.onWake((wake) => {
    const busy = conductor.state(wake.deviceId) !== "idle" || speakingOn(wake.deviceId);
    if (watched.has(wake.deviceId) && !busy && !conversations.has(wake.deviceId)) {
      open(wake.deviceId);
    }
  });

  /** Resolves once the conversation has started and finished saying it. */
  const playedOut = async (deviceId: string, wasSpeaking: boolean) => {
    const speaking = () => speakingOn(deviceId);
    let waited = 0;
    // A reply already playing finishes first; the message follows it.
    if (wasSpeaking) {
      while (speaking() && waited < maxSayMs) {
        await pause(pollMs);
        waited += pollMs;
      }
    }
    for (let started = 0; !speaking() && started < startWaitMs; started += pollMs) {
      await pause(pollMs);
    }
    // Short gaps between sentences don't count as done.
    for (let quiet = 0; quiet < doneQuietMs && waited < maxSayMs; waited += pollMs) {
      await pause(pollMs);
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
    left(deviceId) {
      const conversation = conversations.get(deviceId);
      if (conversation !== undefined)
        void closeWhenDone(conversation, "the camera saw the user leave");
    },
    watch(deviceId): Unsubscribe {
      watched.add(deviceId);
      // Speech outside a conversation is checked once a pause ends it.
      const hearing =
        parts.ears === undefined
          ? undefined
          : createHearing(
              parts.ears(deviceId),
              (utterance) => {
                if (conductor.mic(deviceId) === "answer") return;
                const conversation = conversations.get(deviceId);
                if (conversation === undefined) void notice(deviceId, utterance);
                else if (utterance.close && claudeTalking(conversation)) {
                  void interrupted(conversation, utterance);
                }
              },
              now,
            );
      if (hearing !== undefined) hearings.set(deviceId, hearing);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        hearing?.accept(audio);
        // An agent is hearing its answer here; that answer isn't meant for the conversation.
        if (conductor.mic(deviceId) === "answer") {
          return;
        }
        const conversation = conversations.get(deviceId);
        if (conversation === undefined) {
          parts.wakeWord.accept(deviceId, audio);
          return;
        }
        if (!claudeTalking(conversation)) {
          conversation.bargedIn = false;
          conversation.session.sendAudio(audio);
        } else if (conversation.bargedIn) {
          conversation.session.sendAudio(audio);
        } else if (hearing !== undefined && hearing.closeSpeechMs() >= bargeInMs) {
          // The user talks over Claude's answer: it stops, and the live voice hears them from
          // the start of what they said.
          bargeIn(conversation, hearing.current());
        }
        // Otherwise, while Claude's answer plays, the live voice doesn't hear it and answer it too.
      });
      return () => {
        watched.delete(deviceId);
        hearings.delete(deviceId);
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
