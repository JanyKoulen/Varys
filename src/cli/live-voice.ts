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
  type HeardUser,
  type Hearing,
  joinAudio,
  type Utterance,
} from "../voice/attention.js";
import { onlyListens, promisesWork } from "../voice/live-conversation/promises.js";
import { remainder, type Speech } from "../voice/speech.js";
import type { VoiceCheck } from "../voice/your-voice.js";
import type { DeviceListener } from "./app.js";
import { parseApproval } from "./approve.js";
import {
  asksVarys,
  correctsVarys,
  forVarys,
  namesVarys,
  saysGoodbye,
  speaksToVarys,
} from "./attention.js";
import { type Conductor, createConductor } from "./conductor.js";
import { type Routed, type RouteState, stoppedReply, stopTask } from "./conversation-router.js";
import { createProgressTalk } from "./progress-talk.js";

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
  /** The live voice's own audio. Never played: its words are said in Varys's one voice. */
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
   * Starts saying Claude's words on the device in Varys's one voice, sentence by sentence as
   * they are written, in turn with everything else said there.
   */
  /**
   * Says text in Varys's one voice, after whatever is being said on the device; `queued: false`
   * says it now, for a caller that already has the device's turn.
   */
  startSpeech: (
    deviceId: string,
    options?: { queued?: boolean; idleMs?: number; leadIn?: boolean; lateAfterMs?: number },
  ) => Speech;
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
  /** Turns speech heard outside a conversation into words, to tell whether it was for Varys. */
  transcribe?: (audio: Pcm16Mono16k) => Promise<string>;
  /** Decides where each device's microphone goes; shared with the app's speech queue. */
  conductor?: Conductor;
  /**
   * How long a conversation runs before it closes at the next pause, since a live session
   * costs money while it is open. A conversation still going back and forth carries on.
   */
  maxMs?: number;
  /** Hard limit on one conversation, however lively; three times `maxMs` by default. */
  hardMaxMs?: number;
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
  /** Says its answer. Replaced when the user talks over it while Claude is still working. */
  speech: Speech;
  /** Claude is still working on it; once false, only its answer is being said. */
  running: boolean;
  /** Everything Claude has written so far. */
  written: string;
  /** What was written before the user talked over it: not said again. */
  skipped: string;
  /** Claude's whole answer, once it is done. */
  answer: string | undefined;
}

/** One thing the user said in a conversation, until Varys has dealt with it. */
interface Turn {
  text: string;
  startedAt: number;
  /** The live voice replied to it. */
  replied: boolean;
  /** What the live voice replied. */
  reply: string;
  /** The live voice handed it on to Varys. */
  handedOn: boolean;
  /** The user paused; more words after the pause still belong to it while it is unanswered. */
  paused: boolean;
  settle: NodeJS.Timeout | undefined;
  /**
   * Varys already knows the user said it: the words that opened the conversation, which the
   * live voice hears again a while after they were said.
   */
  vouched: boolean;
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
  /** Past `maxMs`: it closes at the next pause instead of after the whole quiet time. */
  windingDown: boolean;
  windDown: NodeJS.Timeout;
  limit: NodeJS.Timeout;
  /** Hand-offs and tasks in progress; the conversation stays open while there are any. */
  delegating: number;
  tasks: Set<Task>;
  speaker: LiveTranscript["speaker"] | undefined;
  line: string;
  /** Logs what Varys said once it pauses, so the log shows when it was said. */
  saidPause: NodeJS.Timeout | undefined;
  /**
   * Someone else just spoke for Varys, e.g. Claude's answer: the live voice stays silent until
   * the user says something new or Varys asks it to speak, so it can't repeat what was said.
   */
  held: boolean;
  /** The live voice was heard speaking while held, once per hold, for the log. */
  heldNoted: boolean;
  /** What the live voice is saying now, in Varys's one voice. */
  words: Speech | undefined;
  /**
   * The live voice's reply, held back until the user has stopped talking: it can reply to a
   * pause in the middle of a thought. `ended` once the live voice finished it meanwhile.
   */
  waiting: { text: string; since: number; ended: boolean; timer?: NodeJS.Timeout } | undefined;
  /**
   * When Varys last let the user know it heard them: the live voice's reply, "On it." or a line
   * while Claude works. One such filler is enough for a request.
   */
  ackedAt: number | undefined;
  /**
   * The last short reply such as "On it.", dropped if Claude's answer is ready before it plays.
   * `live` for the live voice's reply, which is only a filler if it says nothing.
   */
  filler: { speech: Speech; live: boolean } | undefined;
  /** The live voice's reply still playing, which the user can talk over to stop. */
  playing: Speech | undefined;
  /**
   * Short bits the user said while Claude was working on their request, e.g. "it's called
   * like…": passed on together once it is done, instead of each starting its own turn.
   */
  extra: string[];
  /** Claude's last answer ended in a question, so a "yes" or "okay" answers it. */
  claudeAsked: boolean;
  /** What Varys passed on itself for a live voice that didn't, and when. */
  rescued: { words: string; at: number } | undefined;
  /** It opened on the user's own words, which its first turn is about. */
  openedOnWords: boolean;
  /**
   * It opened on "Hey Varys": what the user starts saying next, in this time, is theirs too,
   * and Varys learns their voice from it.
   */
  learnNext: { from: number; until: number } | undefined;
  /**
   * Claude's answer the user talked over before it was all said: kept, so Varys can offer it
   * once it is free. `offered` once Varys has asked whether to say it.
   */
  unheard: { text: string; offered: boolean } | undefined;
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
/** How long past its limit a conversation stays open for Claude: as long as a request can run. */
const limitGraceMs = 5 * 60_000;
/**
 * The pause that closes a conversation past `maxMs`, unless Claude just asked a question: long
 * enough for the user to answer what Varys said, short enough not to stay open for nothing.
 */
const windDownQuietMs = 30_000;
/** Why a conversation closes when the camera sees the room empty. */
const sawLeave = "the camera saw the user leave";
/**
 * The camera seeing nobody does not end a conversation the user spoke in this recently: a
 * camera can miss someone sitting at a desk.
 */
const stillHereMs = 20_000;
/**
 * How long past the quiet time the user's speech can hold a conversation open while Varys
 * doesn't answer it, e.g. a song playing in the room.
 */
const unansweredMs = 60_000;
/** Varys's words are logged once it has paused this long. */
const saidPauseMs = 1500;
/**
 * The live voice's words come as it says them. Once they stop this long, what it said is said
 * out loud even without a full stop, e.g. "On it": no transcript event says the reply is done.
 */
const liveIdleMs = 700;
/**
 * A short reply from the live voice, e.g. "Okay, checking that.", is dropped if it would wait
 * longer than this behind Claude's answer: by then it no longer fits.
 */
const liveLateMs = 3000;
/**
 * The live voice's reply waits until the microphone has heard no close speech for this long,
 * so it doesn't start while the user is still talking.
 */
const liveQuietMs = 600;
/**
 * A filler such as "Checking…" waits longer: it says nothing, so it is only worth saying once
 * the user has clearly stopped, not in a pause to think.
 */
const fillerQuietMs = 1200;
/** The user's turn is over once they have paused this long. */
const turnPauseMs = 1500;
/**
 * How long after the user's turn the live voice has to reply or hand it on, before Varys
 * deals with it itself: the words are already here, so every second more is only waiting.
 */
const replyWaitMs = 1000;
/** What Varys says as it passes on a request it heard before the conversation opened. */
const passingOn = "On it.";
/** How long after "On it." the live voice has to actually hand the words on. */
const promiseWaitMs = 1000;
/**
 * Varys takes a turn the live voice left only once the microphone has heard no close speech
 * for this long: the user's words come in late and can pause while they go on.
 */
const userDoneMs = 1000;
/** How much longer Varys waits for that, at most, e.g. with a TV close by. */
const userDoneMaxMs = 4000;
/** What is said this soon after "Hey Varys" is the user's request, in their voice. */
const learnAfterWakeMs = 8000;
/** Words in the live voice's transcript are the user's if they spoke this soon before them. */
const heardBeforeMs = 4000;
/** A hand-off of the same words this soon after Varys passed them on is the live voice, late. */
const lateHandOffMs = 8000;
/**
 * Close speech for this long over Claude's answer stops it at once. Anything shorter is
 * checked once said: "stop" stops it, "okay, great" lets it go on.
 */
const bargeInMs = 1000;
/** Close speech for this long over Varys turns it down at once, before anything is decided. */
const duckAfterMs = 250;
/**
 * It stays down this long after the user's last close speech, long enough for "stop" to be
 * understood and stop it; then it comes back up and goes on.
 */
const duckHoldMs = 1500;
/** Close speech this recent means the user is talking now: the microphone sends 100 ms pieces. */
const talkingNowMs = 250;
/** Said while Claude works, this many words or fewer join the request instead of a new turn. */
const extraWords = 4;
/** Bits said meanwhile are passed on once Claude is done only if they add up to this many words. */
const extraMinWords = 2;
/** "Yeah" this soon after Claude's answer is the user acknowledging it, not a new request. */
const acknowledgeMs = 30_000;
/** "Stop" this soon after the user talked over Claude means the answer they just stopped. */
const stopWindowMs = 10_000;
/** Short words said over Varys that stop it. */
const stopWords =
  /^(?:(?:no|oh|okay|ok|hey|varys)\W+)*(stop|wait|hold on|pause|enough|cancel|quiet|be quiet|shut up|shush|sorry)\b/i;
/** How long Varys waits for an answer to "Was that for me?". */
const confirmMs = 10_000;
/** Speech heard this soon after a conversation closed is likely more of it. */
const afterConversationMs = 120_000;
/** Far sound outside a conversation is traced at most this often per device, in one line. */
const farTraceMs = 60_000;
const wasThatForMe = "Was that for me?";
const offerUnheardWords = "You talked over my earlier answer. Want to hear it?";
const saidGoodbye = "the user said goodbye";
/** Said over Varys without wanting it to stop. */
const acknowledgement =
  /^(?:(?:okay|ok|great|good|nice|cool|right|yeah|yes|yep|sure|mm+|m+hm+|uh huh|aha|thanks|thank you|perfect|got it|i see|alright|wow)\W*)+$/i;

/** "Start fresh", "clear the cache", "new conversation", "forget this conversation". */
export const startFresh =
  /\b(start (fresh|over|again from scratch)|clear (the |your )?(cache|context|conversation)|(start a |a )?new conversation|forget (this|the|our) conversation|reset (the |this )?conversation)\b/i;

/** What the live voice is told when Varys lets words go by without a reply. */
const quietResult: HandOffResult = {
  say: "",
  context: "Varys heard that and needs no reply now. Say nothing.",
};

/** What of `answer` is left to say, once `skipped` was cut off: all of it if it isn't a sequel. */
function unsaid(skipped: string, answer: string): string {
  const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
  if (collapse(answer) === collapse(skipped)) return "";
  return remainder(skipped, answer) || answer.trim();
}

/** "Stop", or words that end with "Stop.": the user wants what Claude is doing stopped. */
function saysStop(text: string): boolean {
  const sentences = text.trim().split(/(?<=[.!?…])\s+/);
  return stopTask.test(text.trim()) || stopTask.test(sentences.at(-1) ?? "");
}

/** More than Varys's name and a filler or two: "It's actually the 18 Pro, Varys". */
function saysMore(text: string): boolean {
  const rest = text.replace(
    /\b(?:varys|varis|vares|verys|veris|verus|hey|hi|ok|okay|um|uh|oh)\b/gi,
    "",
  );
  return wordCount(rest) >= 3;
}

/** A reply that says nothing yet: "On it.", "Checking that…", "Mhm." */
function isFiller(reply: string): boolean {
  return promisesWork(reply) || onlyListens(reply);
}

/** Only a sound or a word that asks nothing: "Um.", "Hmm", "Okay, cool.", "Thanks." */
const filler = /^(?:(?:um+|uh+|hm+|mm+|er+|ah+|oh|so|well|like|and)\W*)+$/i;

/** Nothing in it for the agent to act on, though the user said it. */
function saysNothing(words: string): boolean {
  return (
    wordCount(words) === 0 ||
    filler.test(words) ||
    acknowledgement.test(words) ||
    onlyListens(words)
  );
}

/** Words without case or punctuation, to tell the same words handed on twice. */
function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** Claude's answer so far ends in a question. */
const saysQuestion = (task: Task) => task.speech.said().trim().endsWith("?");

/** What the live voice is told when the user's words joined the request Claude is working on. */
const addedResult: HandOffResult = {
  say: "",
  context:
    "Claude is already working on the request, and got these words too: its answer covers them. Say nothing.",
};

/** What the live voice is told when Varys has replied out loud itself. */
const saidByVarys = "Varys has replied out loud itself. Say nothing about it.";

/** What the live voice is told when the user's agent answers out loud itself. */
const claudeAnswers: HandOffResult = {
  say: "",
  context: "The answer is being said out loud, in your voice. Say nothing until it is done.",
};

/**
 * "Hey Varys" opens a conversation on the device that heard it. The live voice listens, replies
 * at once and hands on what the user says; Varys decides where it goes. Everything is said in
 * Varys's one voice, one thing at a time: the live voice's words (its audio is never played),
 * Varys's own replies ("Okay, told the game.") word for word, and Claude's answers as Claude
 * writes them. Once Varys or Claude has spoken, the live voice keeps quiet until the user says
 * something new, so it never says an answer again. Once open, the conversation needs no wake word: it closes after a quiet spell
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
  const hardMaxMs = Math.max(maxMs, parts.hardMaxMs ?? 3 * maxMs);
  const minutes = (ms: number) => Math.round(ms / 60_000);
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

  /** When the user last spoke: their last close speech, or else their last words heard. */
  const userStoppedAt = (conversation: Conversation) =>
    hearings.get(conversation.deviceId)?.lastCloseAt() ?? conversation.lastHeardAt;

  /**
   * Once `speech` has been said, traces when each step of it came after the user stopped
   * talking, to see where the time to answer goes: e.g. the live voice's first words, the
   * first sentence going to the voice, and its first sound going to the speaker.
   */
  function traceTiming(
    who: string,
    stoppedAt: number | undefined,
    speech: Speech,
    before: Array<[string, number]> = [],
  ): void {
    if (stoppedAt === undefined) return;
    void speech.done.then(() => {
      const marks = speech.marks();
      if (marks.audio === undefined) return;
      const steps: Array<[string, number | undefined]> = [
        ...before,
        ["words", marks.text],
        ["sentence ready", marks.sentence],
        ["sound", marks.audio],
      ];
      const shown = steps
        .filter((step): step is [string, number] => step[1] !== undefined && step[1] >= stoppedAt)
        .map(([name, at]) => `${name} +${((at - stoppedAt) / 1000).toFixed(1)}s`);
      detail(`timing of ${who}, from when the user stopped: ${shown.join(", ")}`);
    });
  }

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
    const since = now();
    const { deviceId } = conversation;
    await playedOut(deviceId, speakingOn(deviceId));
    while (conversation.tasks.size > 0 && conversation.closing === reason) await pause(pollMs);
    if (conversation.closing !== reason) return;
    // The camera can miss someone at a desk; the user talking meanwhile says they are there.
    if (reason === sawLeave && (conversation.lastHeardAt ?? 0) > since) {
      conversation.closing = undefined;
      detail("the user spoke after the camera saw nobody, so the conversation stays open");
      return;
    }
    closeSoftly(conversation, reason);
  }

  /** Keeps the live voice silent until the user says something new. */
  function hold(conversation: Conversation): void {
    conversation.held = true;
    conversation.heldNoted = false;
    dropWaiting(conversation, "Varys is saying something else");
  }

  /**
   * Says Varys's own words, word for word, in its one voice, after whatever is being said on
   * the device. The live voice keeps quiet, so it doesn't add its own version.
   */
  function tell(
    conversation: Conversation,
    text: string,
    options: { queued?: boolean } = {},
  ): Speech {
    hold(conversation);
    const speech = parts.startSpeech(conversation.deviceId, options);
    speech.end(text);
    return speech;
  }

  function flush(deviceId: string, conversation: Conversation): void {
    const text = conversation.line.trim();
    // What the live voice said is logged by the speech that says it.
    if (text !== "" && conversation.speaker !== "assistant") {
      detail(`${parts.nameOf(deviceId)} heard: "${text}"`, { kind: "heard" });
    }
    conversation.words?.end();
    conversation.words = undefined;
    if (conversation.waiting !== undefined) conversation.waiting.ended = true;
    conversation.line = "";
  }

  /** Starts saying the live voice's reply in Varys's one voice. */
  function startLive(conversation: Conversation, text: string): Speech {
    // Its words come at the pace it speaks, so a lead-in said alone would leave a gap.
    const words = parts.startSpeech(conversation.deviceId, {
      idleMs: liveIdleMs,
      leadIn: false,
      lateAfterMs: liveLateMs,
    });
    conversation.words = words;
    conversation.playing = words;
    conversation.filler = { speech: words, live: true };
    conversation.ackedAt = now();
    void words.done.then(() => {
      if (conversation.playing === words) conversation.playing = undefined;
    });
    traceTiming("the live voice's reply", userStoppedAt(conversation), words);
    words.write(text);
    return words;
  }

  /**
   * Says the live voice's reply once the user has stopped talking, as the microphone hears it.
   * A filler waits until they have clearly stopped, and is let go if they don't.
   */
  function releaseLive(conversation: Conversation, timed: (line: string) => string): void {
    const waiting = conversation.waiting;
    if (waiting === undefined || conversations.get(conversation.deviceId) !== conversation) return;
    clearTimeout(waiting.timer);
    const filler = isFiller(waiting.text);
    if (talkedWithin(conversation.deviceId, filler ? fillerQuietMs : liveQuietMs)) {
      if (now() - waiting.since < liveLateMs) {
        waiting.timer = setTimeout(() => releaseLive(conversation, timed), pollMs);
        waiting.timer.unref?.();
        return;
      }
      if (filler) {
        dropWaiting(conversation, "the user didn't stop talking", timed);
        return;
      }
    }
    conversation.waiting = undefined;
    const words = startLive(conversation, waiting.text);
    if (waiting.ended) words.end();
  }

  /**
   * Lets go of the live voice's reply before it was said. Unsaid, it answered nothing: what the
   * user says next still belongs to their turn.
   */
  function dropWaiting(
    conversation: Conversation,
    why: string,
    timed: (line: string) => string = (line) => line,
  ): void {
    const waiting = conversation.waiting;
    if (waiting === undefined) return;
    clearTimeout(waiting.timer);
    conversation.waiting = undefined;
    detail(timed(`dropped the live voice's "${waiting.text.trim()}": ${why}`));
    const turn = conversation.turn;
    if (turn !== undefined && !turn.handedOn && turn.reply.trim() === waiting.text.trim()) {
      turn.replied = false;
      turn.reply = "";
    }
  }

  /**
   * Claude's answer is ready: a short filler that hasn't started yet, such as "Checking that.",
   * no longer fits in front of it.
   */
  function dropFillers(conversation: Conversation, timed: (line: string) => string): void {
    const waiting = conversation.waiting;
    if (waiting !== undefined && isFiller(waiting.text)) {
      dropWaiting(conversation, "Claude's answer is ready", timed);
    }
    const filler = conversation.filler;
    conversation.filler = undefined;
    if (filler === undefined) return;
    const { speech } = filler;
    if (speech.stopped || speech.marks().audio !== undefined) return;
    const said = speech.said().trim();
    if (filler.live && said !== "" && !isFiller(said)) return;
    speech.stop();
    detail(timed(`dropped "${said || "the reply"}": Claude's answer is ready`));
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
    // Past the time limit it closes at the next pause, but a question Claude asked gets the
    // usual time for an answer.
    const quietMs =
      conversation.windingDown && !conversation.claudeAsked
        ? Math.min(conversation.quietMs, windDownQuietMs)
        : conversation.quietMs;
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
      if (conversation.windingDown) {
        // A long story can take longer to say than the pause: the pause starts once it ends.
        if (speakingOn(conversation.deviceId)) {
          restartIdle(conversation);
          return;
        }
        closeSoftly(
          conversation,
          `it went quiet for ${Math.round(quietMs / 1000)}s after the ${minutes(maxMs)} minute mark`,
        );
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
    const task: Task = {
      controller: new AbortController(),
      speech: parts.startSpeech(deviceId),
      running: true,
      written: "",
      skipped: "",
      answer: undefined,
    };
    conversation.tasks.add(task);
    traceTiming("Claude's answer", userStoppedAt(conversation), task.speech, [
      ["handed to Claude", now()],
    ]);
    conversation.delegating += 1;
    restartIdle(conversation, "busy");
    const working = conductor.enter(deviceId, "working");
    parts.log("handing it to Claude…");
    const { controller } = task;
    let started = false;
    /** When the user last spoke for this request: a filler after it already let them know. */
    const heardAt = conversation.lastHeardAt ?? now();
    // Until Claude's own words come, a few words about what it is doing fill the wait, unless
    // something already did, such as the live voice's "On it.". Not while the user talks.
    const progress = createProgressTalk({
      now,
      maxLines: 1,
      speaking: () => speakingOn(deviceId) || talkedWithin(deviceId, fillerQuietMs),
      say: (line) => {
        if (started || controller.signal.aborted || conversations.get(deviceId) !== conversation) {
          return;
        }
        if ((conversation.ackedAt ?? Number.NEGATIVE_INFINITY) >= heardAt) {
          detail(timed(`didn't say "${line}" while Claude works: Varys already said it is on it`));
          return;
        }
        detail(timed(`says while Claude works: "${line}"`));
        conversation.ackedAt = now();
        conversation.filler = { speech: tell(conversation, line), live: false };
      },
    });
    try {
      const text = await run(
        (piece) => {
          if (!started && piece.trim() !== "") {
            started = true;
            progress.stop();
            dropFillers(conversation, timed);
            detail(timed("Claude's first words"));
            // Claude answers in its own words: the live voice neither talks over it nor says
            // it again afterwards.
            hold(conversation);
          }
          task.written += piece;
          task.speech.write(piece);
        },
        controller.signal,
        (tool, input) => progress.tool(tool, input),
      );
      progress.stop();
      task.answer = text.trim();
      if (controller.signal.aborted) task.speech.stop();
      else {
        if (!started && text.trim() !== "") {
          dropFillers(conversation, timed);
          hold(conversation);
        }
        // After the user talked over it, only what came since is said, after their reply.
        task.speech.end(task.skipped === "" ? text.trim() : unsaid(task.skipped, text));
      }
    } catch (error) {
      progress.stop();
      parts.log(`Claude failed: ${(error as Error).message}`);
      hold(conversation);
      task.speech.end(task.speech.said() === "" ? "Sorry, something went wrong there." : undefined);
    } finally {
      task.running = false;
      working();
    }
    await task.speech.done;
    conversation.tasks.delete(task);
    // The live voice isn't told what Claude said: it reads such a note as something to say,
    // and says the answer again.
    const said = task.speech.said();
    if (said === "") {
      detail(timed("Claude had nothing to say"));
    } else {
      conversation.lastSaidAt = now();
      conversation.claudeAsked = said.trim().endsWith("?");
    }
    conversation.delegating -= 1;
    restartIdle(conversation, said === "" ? "busy" : "answered");
    if (conversation.tasks.size === 0) await passOnExtra(deviceId, conversation, timed);
    // Claude answering what the user said over its answer knows that answer: nothing to offer.
    if (conversation.unheard?.text !== task.answer) conversation.unheard = undefined;
  }

  /**
   * Once Varys has replied to what the user said over Claude's answer, asks whether to say that
   * answer. A yes says it; anything else lets it go.
   */
  function offerUnheard(conversation: Conversation): void {
    const unheard = conversation.unheard;
    if (unheard === undefined || unheard.offered || conversation.tasks.size > 0) return;
    if (conversations.get(conversation.deviceId) !== conversation) return;
    unheard.offered = true;
    detail("offering the answer the user talked over");
    tell(conversation, offerUnheardWords);
  }

  /** What the user added while Claude worked, passed on as one turn once it is done. */
  async function passOnExtra(
    deviceId: string,
    conversation: Conversation,
    timed: (line: string) => string,
  ): Promise<void> {
    const extra = conversation.extra.splice(0).join(" ").trim();
    if (extra === "" || conversations.get(deviceId) !== conversation) return;
    if (wordCount(extra) < extraMinWords) {
      detail(timed(`let go of "${extra}", said while Claude worked: too little to act on`));
      return;
    }
    detail(timed(`passing on "${extra}", said while Claude worked`));
    const result = await handle(deviceId, conversation, extra, timed);
    if (result.say !== "") tell(conversation, result.say);
  }

  /**
   * Asks "Was that for me?" about words heard without the wake word, in a conversation opened
   * just to ask. The answer comes back as the next hand-off: yes passes the words on, no
   * closes the conversation, and without an answer it closes soon.
   */
  function confirm(conversation: Conversation, words: string): void {
    conversation.pending = words;
    // Varys keeps the words until the user says: the live voice hands on only the answer.
    conversation.session.forget?.();
    conversation.quietMs = confirmMs;
    restartIdle(conversation);
    const { deviceId, session } = conversation;
    detail(`asking "${wasThatForMe}" on ${parts.nameOf(deviceId)}`);
    if (session.inform === undefined) {
      tell(conversation, wasThatForMe);
      return;
    }
    const context = `${userName()} just said "${words}" near you, without saying your name. You are asking whether it was meant for you. If they say yes, hand it on; if not, just say okay.`;
    void (async () => {
      // A conversation that is still connecting asks once it can.
      for (let waited = 0; waited < startWaitMs; waited += pollMs) {
        if (conversations.get(deviceId) !== conversation) return;
        if (session.inform?.(context) === true) {
          tell(conversation, wasThatForMe);
          return;
        }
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
    const unheard = current.unheard;
    if (unheard !== undefined) {
      if (unheard.offered) {
        current.unheard = undefined;
        if (parseApproval(words) === "allow") {
          detail(timed("saying the answer the user talked over, as they asked"));
          return { say: unheard.text };
        }
      } else if (stopWords.test(words)) {
        current.unheard = undefined;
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
      const working = current.tasks.size > 0;
      const asked = current.claudeAsked || [...current.tasks].some(saysQuestion);
      // "Yeah" or "mm" while Claude works or just after its answer acknowledges it.
      const recent = current.lastSaidAt !== undefined && now() - current.lastSaidAt < acknowledgeMs;
      if ((working || recent) && !asked && acknowledgement.test(words)) {
        detail(timed(`stayed quiet about "${words}": it sounded like an acknowledgement`));
        return quietResult;
      }
      // While Claude works, what the user adds joins that request: Claude reads it at its next
      // step and answers it with the rest, instead of a second run piling on.
      const busy = [...current.tasks].some((task) => task.running);
      if (busy && routed.steer?.(words) === true) {
        detail(timed(`added "${words}" to the request Claude is working on`));
        return addedResult;
      }
      // A short bit while Claude works joins the request: passed on once Claude is done.
      if (busy && wordCount(words) <= extraWords) {
        current.extra.push(words);
        detail(timed(`kept "${words}" until Claude is done with the request`));
        return quietResult;
      }
      current.claudeAsked = false;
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
   * Whether the user said a turn's words, or a TV, music or someone else did: their voice, or
   * close speech, was heard while they were said. The words reach the live voice's transcript a
   * moment after they were heard, so a little before the turn counts too.
   */
  function saidByUser(current: Conversation, turn: Turn): HeardUser {
    if (turn.vouched) return { heard: true, why: "it opened the conversation" };
    const hearing = hearings.get(current.deviceId);
    if (hearing === undefined) return { heard: true, why: "nothing tells voices apart here" };
    return hearing.userSince(turn.startedAt - heardBeforeMs);
  }

  /**
   * What the user said and the live voice neither answered nor handed on. In an open
   * conversation, the user's own speech, close to the device or in their voice, is meant for
   * Varys and goes on to the agent, which stays silent about what wasn't; no word list decides
   * and Varys doesn't ask "Was that for me?". Anything else is traced with the reason, so
   * nothing is heard and silently dropped.
   */
  async function unanswered(
    current: Conversation,
    turn: Turn,
    timed: (line: string) => string,
  ): Promise<void> {
    const { deviceId } = current;
    const words = turn.text.trim();
    if (words === "" || conversations.get(deviceId) !== current) return;
    const stayQuiet = (why: string) => letGo(current, words, why, timed);
    if (conductor.state(deviceId) === "asking") {
      stayQuiet("it was the answer to a question, and went to whoever asked");
      return;
    }
    const user = saidByUser(current, turn);
    if (!user.heard) {
      stayQuiet(user.why);
      return;
    }
    // "It's actually the 18 Pro" just after Varys answered puts that answer right.
    const answeredJustNow =
      current.lastSaidAt !== undefined && now() - current.lastSaidAt < acknowledgeMs;
    let why: string;
    // "Yes, do it" to Claude's "Should I send it?": the live voice lets a bare answer pass.
    if (current.claudeAsked && parseApproval(words) !== "unclear") {
      why = "it answers Claude's question";
    } else if (answeredJustNow && correctsVarys(words)) {
      why = "it corrects what Varys said";
    } else if (namesVarys(words)) {
      why = "it was said to Varys by name";
    } else if (saysNothing(words)) {
      stayQuiet("there was nothing in it to act on");
      return;
    } else if (!turn.vouched && !hearings.has(deviceId)) {
      // Nothing tells the user from music or a TV here: only what sounds like a request goes on.
      if (forVarys(words, { busyRoom: false, recentlyTalked: false }).verdict === "no") {
        stayQuiet("it didn't sound like a question or a request");
        return;
      }
      why = "it sounded like a request, in the conversation";
    } else {
      why = `${user.why === "it was in your voice" ? "it was in your voice" : "it was said close by"}, in the conversation`;
    }
    detail(timed(`the live voice didn't answer "${words}", but ${why}`));
    await takeOver(current, turn, words, timed);
  }

  /**
   * The live voice said "On it." and never handed the words on. Nothing would happen, and the
   * user would wait for something that never comes, so Varys passes them on itself.
   */
  async function promised(
    current: Conversation,
    turn: Turn,
    timed: (line: string) => string,
  ): Promise<void> {
    const { deviceId } = current;
    const words = turn.text.trim();
    if (words === "" || conversations.get(deviceId) !== current) return;
    if (conductor.state(deviceId) === "asking") return;
    const user = saidByUser(current, turn);
    if (!user.heard) {
      letGo(current, words, user.why, timed);
      return;
    }
    detail(timed(`the live voice said "${turn.reply.trim()}" but didn't hand on "${words}"`));
    await takeOver(current, turn, words, timed);
  }

  /**
   * Varys stays quiet about words the live voice heard and didn't hand on, and has the live
   * voice forget them too: kept, they would go out at the front of the next request.
   */
  function letGo(
    current: Conversation,
    words: string,
    why: string,
    timed: (line: string) => string,
  ): void {
    detail(timed(`stayed quiet about "${words}": ${why}`));
    current.session.forget?.();
  }

  /**
   * Varys passes on the words of a turn the live voice didn't hand on, itself. The live voice
   * keeps quiet about them, and if it hands them on late after all, that is let go.
   */
  async function takeOver(
    current: Conversation,
    turn: Turn,
    words: string,
    timed: (line: string) => string,
  ): Promise<void> {
    turn.handedOn = true;
    current.rescued = { words, at: now() };
    current.session.forget?.();
    hold(current);
    const result = await handle(current.deviceId, current, words, timed);
    if (result.say !== "") tell(current, result.say);
  }

  /**
   * Passes on what the user said to Varys before the conversation opened, with a quick "On it."
   * if it was a request, and tells the live voice what was said, so it can follow the
   * conversation without answering it again.
   */
  async function passOn(
    current: Conversation,
    words: string,
    timed: (line: string) => string,
  ): Promise<void> {
    const { deviceId, session } = current;
    current.lastHeardAt = now();
    detail(`${parts.nameOf(deviceId)} heard: "${words}"`, { kind: "heard" });
    detail(timed("Varys passes it on itself, as it already heard it"));
    // "Varys, I think it was the other song" promises nothing: the agent decides what it needs.
    if (asksVarys(words)) {
      current.ackedAt = now();
      current.filler = { speech: tell(current, passingOn), live: false };
    } else hold(current);
    const context = `${userName()} just said to you: "${words}". Varys has passed it on and the answer will be said out loud. Say nothing about it.`;
    if (session.inform !== undefined) {
      void (async () => {
        // A conversation that is still connecting is told once it can be.
        for (let waited = 0; waited < startWaitMs; waited += pollMs) {
          if (conversations.get(deviceId) !== current) return;
          if (session.inform?.(context) === true) return;
          await pause(pollMs);
        }
      })();
    }
    const result = await handle(deviceId, current, words, timed);
    if (result.say !== "") tell(current, result.say);
  }

  /** The microphone heard the user close by this recently, so they may not be done. */
  const talkedWithin = (deviceId: string, ms: number) => {
    const lastClose = hearings.get(deviceId)?.lastCloseAt();
    return lastClose !== undefined && now() - lastClose < ms;
  };

  /**
   * Settles the turn once the user has stopped talking. Their words come late and can pause
   * while they go on, so the microphone has the last word on whether they are done: words
   * said meanwhile join the turn.
   */
  function settleWhenQuiet(
    current: Conversation,
    turn: Turn,
    timed: (line: string) => string,
    since = now(),
  ): void {
    if (talkedWithin(current.deviceId, userDoneMs) && now() - since < userDoneMaxMs) {
      turn.settle = setTimeout(() => settleWhenQuiet(current, turn, timed, since), pollMs);
      turn.settle.unref?.();
      return;
    }
    settled(current, turn, timed);
  }

  /** The time the live voice had to deal with the turn is up. */
  function settled(current: Conversation, turn: Turn, timed: (line: string) => string): void {
    if (current.turn === turn) current.turn = undefined;
    if (turn.handedOn) return;
    // "Stop" while Claude works: the live voice may say "Okay, stopping." without handing it
    // on, and Claude would go on and answer anyway.
    if ([...current.tasks].some((task) => task.running) && saysStop(turn.text)) {
      turn.handedOn = true;
      current.session.forget?.();
      stopTasks(current);
      parts.log("stopped Claude's task, as the user asked");
      if (!turn.replied) tell(current, stoppedReply);
      return;
    }
    if (current.pending !== undefined && parseApproval(turn.text) !== "unclear") {
      // The live voice heard the answer to "Was that for me?" without handing it on.
      current.session.forget?.();
      void handle(current.deviceId, current, turn.text.trim(), timed).then((result) => {
        if (result.say !== "" && !turn.replied) tell(current, result.say);
      });
      return;
    }
    // "Yes." to "It's actually the 18 Pro, Varys" only shows the live voice heard its name.
    if (!turn.replied || (onlyListens(turn.reply) && saysMore(turn.text))) {
      void unanswered(current, turn, timed);
    } else if (promisesWork(turn.reply)) void promised(current, turn, timed);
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
    const wait = promisesWork(turn.reply) ? promiseWaitMs : replyWaitMs;
    turn.settle = setTimeout(() => settleWhenQuiet(current, turn, timed), wait);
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
      const rescued = current.rescued;
      if (
        rescued !== undefined &&
        now() - rescued.at < lateHandOffMs &&
        plain(rescued.words).includes(plain(words))
      ) {
        detail(timed("the live voice handed on what Varys had already passed on"));
        return quietResult;
      }
      const turn = current.turn;
      if (turn !== undefined) turn.handedOn = true;
      flush(deviceId, current);
      detail(traceBlock(timed("the user's words, as handed on:"), words));
      // Inside a conversation the microphone hears the TV and music too, and the live voice
      // hands those on: words not in the user's voice, or far away, aren't the user's.
      const user = turn === undefined ? undefined : saidByUser(current, turn);
      if (user?.heard === false) {
        detail(timed(`stayed quiet about "${words}": ${user.why}`));
        return quietResult;
      }
      const result = await handle(deviceId, current, words, timed);
      if (result.say === "") return result;
      tell(current, result.say);
      offerUnheard(current);
      return { say: "", context: saidByVarys };
    };

    parts.log(
      from === undefined
        ? `heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`
        : `paying attention on ${parts.nameOf(deviceId)}, without the wake word…`,
      { kind: "heard" },
    );
    const session = parts.conversation.start(parts.profile(), handOff, deviceId);
    // Past `maxMs` the conversation closes at the next pause, so the user isn't cut off in the
    // middle of a sentence or just after Varys asked something.
    const windDown = setTimeout(() => {
      current.windingDown = true;
      detail(timed(`past ${minutes(maxMs)} minutes: the conversation closes at the next pause`));
      if (current.delegating === 0) restartIdle(current, "busy");
    }, maxMs);
    windDown.unref?.();
    const atLimit = `it reached the ${minutes(hardMaxMs)} minute limit`;
    const limit = setTimeout(() => {
      if (current.tasks.size === 0) {
        closeSoftly(current, atLimit);
        return;
      }
      // The live voice can go, but not with Claude's work: it closes once that is done.
      detail(timed("the time limit came while Claude was working, so it waits for Claude"));
      void closeWhenDone(current, atLimit);
      current.limit = setTimeout(() => {
        if (current.tasks.size > 0) tell(current, "Sorry, that took too long, so I stopped it.");
        closeSoftly(current, `${atLimit}, and Claude was still working`);
      }, limitGraceMs);
      current.limit.unref?.();
    }, hardMaxMs);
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
      windingDown: false,
      windDown,
      limit,
      delegating: 0,
      tasks: new Set(),
      speaker: undefined,
      line: "",
      saidPause: undefined,
      held: false,
      heldNoted: false,
      words: undefined,
      waiting: undefined,
      ackedAt: undefined,
      filler: undefined,
      playing: undefined,
      extra: [],
      claudeAsked: false,
      rescued: undefined,
      unheard: undefined,
      openedOnWords: from !== undefined && from.confirm !== true,
      learnNext: from === undefined ? { from: now(), until: now() + learnAfterWakeMs } : undefined,
    };
    conversation = current;
    conversations.set(deviceId, current);
    const talking = conductor.enter(deviceId, "talking");
    parts.log(`conversation started on ${parts.nameOf(deviceId)}`);
    restartIdle(current);

    let replied = false;
    const stopTranscripts = session.onTranscript((update) => {
      if (update.speaker === "user") current.held = false;
      else if (current.held) {
        if (!current.heldNoted) {
          current.heldNoted = true;
          detail(timed("the live voice started talking on its own, kept it quiet"));
        }
        return;
      }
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
        // The user went on: the reply held back for them to stop came too early.
        dropWaiting(current, "the user went on talking", timed);
        current.lastHeardAt = now();
        const last = current.turn;
        const turn =
          last !== undefined && !last.replied && !last.handedOn
            ? last
            : {
                text: "",
                startedAt: now(),
                replied: false,
                reply: "",
                handedOn: false,
                paused: false,
                settle: undefined,
                vouched: current.openedOnWords,
              };
        current.openedOnWords = false;
        current.turn = turn;
        if (turn.paused && turn.text !== "" && !/\s$/.test(turn.text)) turn.text += " ";
        turn.paused = false;
        turn.text += update.text;
        stopOverVoice(current, turn.text);
        clearTimeout(turn.settle);
        turn.settle = setTimeout(() => endTurn(current, turn, timed), turnPauseMs);
        turn.settle.unref?.();
      } else {
        if (current.words !== undefined) current.words.write(update.text);
        else if (current.waiting !== undefined) current.waiting.text += update.text;
        else {
          current.waiting = { text: update.text, since: now(), ended: false };
          releaseLive(current, timed);
        }
        const turn = current.turn;
        if (turn !== undefined) {
          turn.replied = true;
          turn.reply += update.text;
          // The user is done and the live voice promised: it needn't wait out the reply time.
          if (turn.paused && !turn.handedOn && promisesWork(turn.reply)) {
            clearTimeout(turn.settle);
            turn.settle = setTimeout(() => settleWhenQuiet(current, turn, timed), promiseWaitMs);
            turn.settle.unref?.();
          }
        }
        current.lastSaidAt = now();
        current.saidPause = setTimeout(() => flush(deviceId, current), saidPauseMs);
        current.saidPause.unref?.();
      }
      current.line += update.text;
      restartIdle(current, update.speaker === "user" ? "heard" : "answered");
    });

    // Varys speaks in one voice: the live voice's own audio is never played, only its words,
    // said by the same voice as everything else, one thing at a time.
    if (session.audio !== undefined) {
      const audio = session.audio;
      void (async () => {
        for await (const _ of audio);
      })().catch(() => {});
    }

    if (from?.confirm === true) {
      confirm(current, from.words);
    } else if (from !== undefined && session.hear === undefined && speaksToVarys(from.words)) {
      // "Varys, could you…": Varys already heard what the user wants, so it goes on at once,
      // rather than after the live voice has heard it again and decided to hand it on.
      void passOn(current, from.words, timed);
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
      clearTimeout(current.waiting?.timer);
      current.waiting = undefined;
      flush(deviceId, current);
      clearTimeout(current.idle);
      clearTimeout(current.windDown);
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

  /**
   * The user talks over the live voice's own reply, e.g. "stop" during a long story. The live
   * voice hears them and stops its reply, but what it already wrote would still be said, so
   * Varys stops saying it. An acknowledgement such as "okay" lets it go on, and so does sound
   * from across the room.
   */
  function stopOverVoice(conversation: Conversation, said: string): void {
    const playing = conversation.playing;
    if (playing === undefined || playing.stopped || !speakingOn(conversation.deviceId)) return;
    const words = said.trim();
    const wanted = stopWords.test(words) || (wordCount(words) >= 3 && !acknowledgement.test(words));
    if (!wanted) return;
    const lastClose = hearings.get(conversation.deviceId)?.lastCloseAt();
    if (
      hearings.has(conversation.deviceId) &&
      (lastClose === undefined || now() - lastClose > 4000)
    ) {
      return;
    }
    playing.stop();
    conversation.playing = undefined;
    parts.log("the user talked over Varys, so it stopped talking");
  }

  /**
   * Devices where Varys is turned down because the user is talking over it, each with the
   * timer that checks whether to turn it back up: the microphone may send nothing in a silence.
   */
  const ducked = new Map<string, ReturnType<typeof setTimeout> | undefined>();

  /** When Varys was first seen speaking on each device, in what it is saying now. */
  const speakingSince = new Map<string, number>();

  const unduck = (deviceId: string) => {
    if (!ducked.has(deviceId)) return;
    clearTimeout(ducked.get(deviceId));
    ducked.delete(deviceId);
    parts.speaking?.duck?.(deviceId, false);
  };

  /**
   * The moment the user talks over Varys it gets quieter, the way a person stops to listen,
   * while what they said is worked out: "stop" then stops it, "okay" lets it go on at full
   * volume. A voice Varys can tell isn't the user's doesn't turn it down.
   */
  function duckOver(deviceId: string, hearing: Hearing): void {
    const duck = parts.speaking?.duck;
    if (duck === undefined) return;
    const speaking = speakingOn(deviceId);
    if (!speaking) speakingSince.delete(deviceId);
    else if (!speakingSince.has(deviceId)) speakingSince.set(deviceId, now());
    if (!ducked.has(deviceId)) {
      if (!speaking || hearing.closeSpeechMs() < duckAfterMs) return;
      // Not the chime, or the first sound of a reply the user is just finishing their words over.
      if (now() - (speakingSince.get(deviceId) ?? now()) < duckAfterMs) return;
      // Talking now, not just before Varys started, e.g. "Hey Varys" as the chime plays.
      const lastClose = hearing.lastCloseAt();
      if (lastClose === undefined || now() - lastClose > talkingNowMs) return;
      if (hearing.voiceNow() === "other") return;
      duck(deviceId, true);
    } else if (!speaking) {
      unduck(deviceId);
      return;
    }
    const lastClose = hearing.lastCloseAt() ?? now();
    const left = duckHoldMs - (now() - lastClose);
    if (left <= 0) {
      unduck(deviceId);
      return;
    }
    clearTimeout(ducked.get(deviceId));
    const timer = setTimeout(() => duckOver(deviceId, hearing), left);
    timer.unref?.();
    ducked.set(deviceId, timer);
  }

  /** Claude's answer is playing, so the live voice doesn't hear the microphone. */
  const claudeTalking = (conversation: Conversation) =>
    conversation.tasks.size > 0 && speakingOn(conversation.deviceId);

  /** Stops Claude's answer, and the live voice hears what the user said over it. */
  function bargeIn(conversation: Conversation, audio: Pcm16Mono16k[]): void {
    if (conversation.bargedIn) return;
    conversation.bargedIn = true;
    conversation.stoppedAt = now();
    for (const task of conversation.tasks) {
      task.speech.stop();
      if (task.running) {
        // Claude is still working: what it writes from now on is said after the user's reply,
        // instead of going nowhere.
        task.skipped = task.written;
        task.speech = parts.startSpeech(conversation.deviceId);
      } else if (task.answer !== undefined && task.answer !== "") {
        conversation.unheard = { text: task.answer, offered: false };
      }
    }
    conversation.words?.stop();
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
    if (!utterance.mine) {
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
      // In the user's own voice, it isn't the TV that was on.
      busyRoom: utterance.busyRoom && utterance.voice !== "user",
      recentlyTalked: ended !== undefined && now() - ended < afterConversationMs,
    });
    // Called by name, it was the user: Varys learns their voice from it.
    if (namesVarys(words)) hearings.get(deviceId)?.learn(utterance);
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
      // "Hey Varys" is the user: Varys learns their voice from it.
      hearings.get(wake.deviceId)?.vouch();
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
  const nextAnswer = (conversation: Conversation, signal: AbortSignal, question: Speech) => {
    let cancel = () => {};
    const text = new Promise<string>((resolve) => {
      let heard = "";
      let heardAt: number | undefined;
      // Words from before the question are about something else; from when it plays, they
      // are the answer, even over its end.
      let asked = false;
      let pause: NodeJS.Timeout | undefined;
      const playing = setInterval(() => {
        if (speakingOn(conversation.deviceId)) asked = true;
      }, pollMs);
      void question.done.then(() => {
        asked = true;
      });
      const done = () => {
        clearTimeout(pause);
        clearInterval(playing);
        stop();
        signal.removeEventListener("abort", done);
        const answer = heard.trim();
        // A TV saying "yes" doesn't answer for the user.
        const user =
          answer === "" || heardAt === undefined
            ? undefined
            : hearings.get(conversation.deviceId)?.userSince(heardAt - heardBeforeMs);
        if (user?.heard === false) {
          detail(`stayed quiet about "${answer}" as the answer: ${user.why}`);
          resolve("");
          return;
        }
        resolve(answer);
      };
      const stop = conversation.session.onTranscript((update) => {
        if (update.speaker === "assistant") {
          if (heard.trim() !== "") done();
          return;
        }
        if (!asked) return;
        heardAt ??= now();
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
    inform(deviceId) {
      // Varys said something in another voice: the live voice keeps quiet rather than repeat it.
      const conversation = conversations.get(deviceId);
      if (conversation !== undefined) hold(conversation);
    },
    ask(deviceId, question, signal) {
      const conversation = conversations.get(deviceId);
      // Without a live voice, the answer is heard the usual way.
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
            // Listening starts with the question, so a quick "yes" isn't missed. The asker
            // already has the device's turn, so the question is said now.
            const said = tell(conversation, question, { queued: false });
            return nextAnswer(conversation, signal, said).text;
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
      if (conversation === undefined) return;
      const heard = conversation.lastHeardAt;
      if (heard !== undefined && now() - heard < stillHereMs) {
        detail(
          "the camera saw nobody, but the user spoke just now, so the conversation stays open",
        );
        return;
      }
      void closeWhenDone(conversation, sawLeave);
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
                if (utterance.voice === "user" && utterance.close) {
                  parts.onUserSpoke?.(deviceId, utterance.startedAt);
                }
                if (conductor.mic(deviceId) === "answer") return;
                const conversation = conversations.get(deviceId);
                if (conversation === undefined) {
                  void notice(deviceId, utterance);
                } else if (utterance.mine && claudeTalking(conversation)) {
                  void interrupted(conversation, utterance);
                } else if (
                  conversation.learnNext !== undefined &&
                  utterance.startedAt >= conversation.learnNext.from &&
                  utterance.startedAt <= conversation.learnNext.until
                ) {
                  // What the user asked right after "Hey Varys", unless Varys was talking.
                  conversation.learnNext = undefined;
                  if (!speakingOn(deviceId)) hearings.get(deviceId)?.learn(utterance);
                }
              },
              now,
              {
                ...(parts.voice === undefined ? {} : { voice: parts.voice }),
                ...(parts.trace === undefined ? {} : { trace: parts.trace }),
              },
            );
      if (hearing !== undefined) hearings.set(deviceId, hearing);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        hearing?.accept(audio);
        if (hearing !== undefined) duckOver(deviceId, hearing);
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
        } else if (
          hearing !== undefined &&
          hearing.closeSpeechMs() >= bargeInMs &&
          (parts.voice?.ready() === true ? hearing.voiceNow() === "user" : true)
        ) {
          // The user talks over Claude's answer: it stops, and the live voice hears them from
          // the start of what they said. Once Varys knows their voice, only their voice does.
          bargeIn(conversation, hearing.current());
        }
        // Otherwise, while Claude's answer plays, the live voice doesn't hear it and answer it too.
      });
      return () => {
        watched.delete(deviceId);
        hearings.delete(deviceId);
        unduck(deviceId);
        speakingSince.delete(deviceId);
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
