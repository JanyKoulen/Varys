import { parseApproval } from "../chats/approve.js";
import type { AudioChunk, HandOff, Pcm16Mono16k } from "../core/providers.js";
import { traceBlock } from "../core/trace.js";
import { errorMessage } from "../core/unknown.js";
import type { ActivityDetail } from "../server/activity.js";
import { joinPcm16 } from "../voice/audio.js";
import { type HeardUser, type Hearing, keptMs, type Utterance } from "../voice/hearing.js";
import { asksFreshStart, saysHold, saysStop, trailsOff } from "../voice/phrases.js";
import type { Speech } from "../voice/speech.js";
import { createTurnEnd, type TurnEnd } from "../voice/turn-model.js";
import { askInConversation } from "./agent-question.js";
import { asksVarys, saysGoodbye, speaksToVarys } from "./attention.js";
import type { Conductor } from "./conductor.js";
import { type Routed, stoppedReply, type TaskRun } from "./conversation-router.js";
import { createFillers } from "./fillers.js";
import type { LiveVoiceParts, LiveVoiceSession } from "./live-voice-parts.js";
import { type SpokenAnswer, startSpokenAnswer } from "./spoken-answer.js";
import { createStayingOpen } from "./staying-open.js";
import { bargesInNow } from "./talk-over.js";
import {
  acknowledgeMs,
  answerNow,
  decideTurn,
  echoes,
  enoughToAdd,
  fillerQuietMs,
  handedOnLate,
  mayCommand,
  midSpeechMs,
  shortAddition,
  stopsAnswer,
  talkedWithin,
  userDoneMaxMs,
  whileBusy,
} from "./turn-rules.js";
import { createTurnTaker, type Turn } from "./turn-taker.js";

// One conversation on one device, from "Hey Varys" until it closes: the heart of how Varys talks.
// The live voice (or local-voice.ts without one) hears the words; turn-taker.ts gathers them into
// turns; conversation-router.ts decides where each turn goes; spoken-answer.ts says the answer as
// it is written; fillers.ts lets the live voice say "On it." meanwhile. This file holds them
// together and decides when the conversation closes. `createConversation` below says how.

/** How long Varys waits for what it is about to say to start playing. */
const startWaitMs = 5000;
/** How long Varys waits, at most, for what it is saying to finish. */
const maxSayMs = 60_000;
/** Speech has finished once the device has been quiet this long. */
const doneQuietMs = 700;
/**
 * How often the speaker, and whether the user is done with a turn, are looked at: the speaker
 * only says whether it is playing when asked, and a turn ends with time passing.
 */
const pollMs = 100;
/** A hand-off this soon after an agent's question was answered is the live voice passing it on. */
const answerEchoMs = 8000;
/** Why a conversation closes when the camera sees the room empty. */
const sawLeave = "the camera saw the user leave";
/**
 * The camera seeing nobody does not end a conversation the user spoke in this recently: a
 * camera can miss someone sitting at a desk.
 */
const stillHereMs = 20_000;
/** What Varys says as it passes on a request it heard before the conversation opened. */
const passingOn = "On it.";
/** What Varys says when Claude works a while and there is no working sound to say it. */
export const workingLine = "Working on it.";
/** How long Claude works on a request, with no words yet, before the working sound plays. */
const workingSoundMs = 5000;
/** How soon the working sound is tried again while Varys or the user is talking. */
const workingRetryMs = 300;
/** What is said this soon after "Hey Varys" is the user's request, in their voice. */
const learnAfterWakeMs = 8000;
/** Words in the live voice's transcript are the user's if they spoke this soon before them. */
const heardBeforeMs = 4000;
/** "Stop" this soon after the user talked over Claude means the answer they just stopped. */
const stopWindowMs = 10_000;
/**
 * What the user said over Claude's answer came to nothing this soon after: a hum, a cough, a
 * word to someone else. The answer they talked over is offered again, as a person picks up
 * after a false start.
 */
const falseStartMs = 60_000;
/** How long Varys waits for an answer to "Was that for me?". */
const confirmMs = 10_000;
/** How long other agents' words wait for the user to answer what Claude just asked them. */
const answerWaitMs = 30_000;
const wasThatForMe = "Was that for me?";
const offerUnheardWords = "You talked over my earlier answer. Want to hear it?";
const saidGoodbye = "the user said goodbye";
/** What Varys says as the user ends the conversation. */
const goodbyeReply = "Okay, talk soon.";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface HandleOptions {
  /**
   * The words steer what Varys or Claude is doing, as "I'm done" does while Varys watches: not
   * a goodbye, though they may sound like one.
   */
  steering?: boolean;
}

/** Speech heard without the wake word, which a conversation opens with. */
export interface OpenedBy {
  words: string;
  /** Its audio, for a live voice that hears the microphone. */
  audio: Pcm16Mono16k[];
  /** Varys can't tell whether it was meant for it: it asks "Was that for me?" first. */
  confirm: boolean;
}

export interface ConversationParts {
  deviceId: string;
  /** What the live voice was set up with: how to hear, route and speak. */
  live: LiveVoiceParts;
  /** Hears the device's microphone for close speech and the user's voice, if anything does. */
  hearing: Hearing | undefined;
  /** Speech heard without the wake word that opened it, if that is how it opened. */
  openedBy?: OpenedBy;
  /** Decides who speaks and where the device's microphone goes. */
  conductor: Conductor;
  /** How long it runs before it closes at the next pause, and how long at most. */
  maxMs: number;
  hardMaxMs: number;
  /** In the log with transcripts shown, otherwise only in the trace. */
  detail: (line: string, extra?: ActivityDetail) => void;
  now: () => number;
  /** It has ended: called before the closing tone and the log, e.g. to let the device go. */
  onEnded: () => void;
}

/** One open conversation on a device, as the device's listener sees it. */
export interface Conversation {
  /** The device's microphone heard more: the live voice hears it, unless Claude is talking. */
  microphone(audio: Pcm16Mono16k): void;
  /** The device's ears heard an utterance while it is open. */
  heard(utterance: Utterance): void;
  /**
   * Asks an agent's question in it and resolves with what the user says next; undefined when it
   * can't, e.g. with a voice that hears words rather than the microphone. Calls `asked` once
   * the question has been said.
   */
  ask(
    question: string,
    signal: AbortSignal,
    asked?: () => void,
  ): Promise<string | undefined> | undefined;
  /** Varys said something outside it: the live voice keeps quiet rather than repeat it. */
  hush(): void;
  /**
   * The user is in the middle of saying something, Varys works on or says the answer to it, or
   * Claude just asked them something they haven't answered yet. Other agents' words wait.
   */
  busy(): boolean;
  /** The camera saw the user leave: it closes once Varys and Claude are done. */
  left(): void;
  /** Closes it now, for `reason`. */
  close(reason: string): void;
}

/**
 * A conversation on one device, from "Hey Varys" until it closes. The live voice hears the
 * user and hands on what they say; Varys gathers it into turns, decides when the user is done
 * and where their words go, and Claude answers. Everything is said in Varys's one voice, one
 * thing at a time: Varys's own replies ("Okay, told the game.") word for word, Claude's answers
 * as Claude writes them, and at most a filler from the live voice, such as "On it.". It needs no
 * wake word once open: it closes after a quiet spell with nothing being worked on, when the
 * user says goodbye, when the camera sees them leave, or when the live voice ends it.
 */
export function createConversation(parts: ConversationParts): Conversation {
  const { deviceId, live, hearing, conductor, now, detail, openedBy } = parts;
  const wokeAt = now();
  /** Times a step from the wake word, to see where time goes with transcripts shown. */
  const timed = (line: string) => `+${((now() - wokeAt) / 1000).toFixed(1)}s ${line}`;
  const step = (line: string) => detail(timed(line));
  const name = () => live.nameOf(deviceId);
  const speaking = () => live.speaking?.isSpeaking(deviceId) === true;
  const lastCloseAt = () => hearing?.lastCloseAt();

  /** The conversation has ended: nothing more is said or decided in it. */
  let over = false;
  /** Words Varys asked "Was that for me?" about, until the user says. */
  let pending: string | undefined;
  /** Why it is closing once Varys and Claude are done, if it is. */
  let closing: string | undefined;
  /** Varys closed it itself, so the closing tone plays. */
  let softClose = false;
  /** Why Varys closed it, for the log. Undefined if the live voice or the connection ended it. */
  let closedBecause: string | undefined;
  /** The user talked over Claude's answer: what they say goes to the live voice. */
  let bargedIn = false;
  /** When the user last talked over Claude's answer and stopped it. */
  let stoppedAt: number | undefined;
  let lastSaidAt: number | undefined;
  let lastHeardAt: number | undefined;
  /** Claude's answers in progress, being worked on or said. */
  const answers = new Set<SpokenAnswer>();
  /** Claude's answers let go before they were heard, as the user went on to something new. */
  const dropped = new Set<SpokenAnswer>();
  /** Ends the device's "working" state for each of Claude's answers still being worked on. */
  const workingHolds = new Set<() => void>();
  /** Claude's answers waiting for the user to be done, each looking again when asked. */
  const waitingForUser = new Set<() => void>();
  /**
   * Short bits the user said while Claude was working on their request, e.g. "it's called
   * like…": passed on together once it is done, instead of each starting its own turn.
   */
  const extra: string[] = [];
  /** Claude's last answer ended in a question, so a "yes" or "okay" answers it. */
  let claudeAsked = false;
  /** What Varys last passed on, and when: a hand-off of the same words after it is late. */
  let taken: { words: string; at: number } | undefined;
  /**
   * It opened on "Hey Varys": what the user starts saying next, in this time, is theirs too,
   * and Varys learns their voice from it.
   */
  let learnNext =
    openedBy === undefined ? { from: now(), until: now() + learnAfterWakeMs } : undefined;
  /**
   * Claude's answer the user talked over before it was all said: kept, so Varys can offer it
   * once it is free. `offered` once Varys has asked whether to say it.
   */
  let unheard: { text: string; offered: boolean; at: number } | undefined;
  /** The user's words on their way to Claude, while where they go is worked out. */
  let routing = 0;
  /** How often the user stopped Claude: words still on their way when they did don't start it. */
  let stops = 0;

  /** Plays a short sound on the device, such as the one that says Varys heard the user. */
  const playTone = (tone: AudioChunk) => {
    live.speakers
      .play(
        deviceId,
        (async function* () {
          yield tone;
        })(),
      )
      .catch(() => {});
  };
  const { heardTone, workingTone } = live;

  const fillers = createFillers({
    startSpeech: (options) => live.startSpeech(deviceId, options),
    ...(heardTone === undefined ? {} : { heard: () => playTone(heardTone) }),
    open: () => !over,
    speaking,
    lastCloseAt,
    canTell: () => hearing !== undefined,
    onLiveFiller: (speech) => {
      lastSaidAt = now();
      traceTiming("the live voice's reply", userStoppedAt(), speech);
      stayingOpen.restart();
    },
    detail: step,
    log: live.log,
    now,
  });

  /** When the user's last turn was over: their next one starts after it. */
  let turnOverAt: number | undefined;
  let turnEnd: TurnEnd | undefined;
  /**
   * Whether the user sounds done in their pause, from what they said since their last turn or
   * Varys's last words. The model may still be on its way when the conversation opens.
   */
  const finished = () => {
    const model = live.turnModel?.();
    if (model === undefined || hearing === undefined) return undefined;
    turnEnd ??= createTurnEnd({ model, hearing, now, trace: step });
    const from = Math.max(turnOverAt ?? wokeAt - keptMs, live.saidAt?.(deviceId) ?? 0);
    return turnEnd.finished(from);
  };

  const turns = createTurnTaker({
    now,
    lastCloseAt,
    canTell: () => hearing !== undefined,
    finished,
    vouchFirst: openedBy !== undefined && !openedBy.confirm,
    pollMs,
    onOver: (turn) => {
      if (over) return;
      turnOverAt = now();
      // Whatever comes of it, its hand-offs don't wait on it any more.
      const decided = endOfTurn(turn).finally(() => turns.decided(turn));
      inBackground(decided, "acting on what the user said");
      userMayBeDone();
    },
  });

  const handOff: HandOff = async (heard) => {
    // While an agent's question is open, the live voice may hand on its answer as well; that
    // agent already has it.
    if (conductor.state(deviceId) === "asking") {
      const open = turns.open;
      if (open !== undefined) open.handedOn = true;
      step("kept the answer from going anywhere else");
      return;
    }
    const words = heard.trim();
    // The live voice is late about words Varys already dealt with: it hands on nothing new,
    // or the same words again, and passing them on would start the request twice.
    if (words === "") {
      step("the live voice handed on nothing new");
      return;
    }
    if (handedOnLate(taken, words, now())) {
      step("the live voice handed on what Varys had already passed on");
      return;
    }
    logHeard();
    detail(traceBlock(timed("the user's words, as handed on:"), words));
    // Varys passes them on once the microphone says the user is done, not before: a hand-off
    // in a pause to think would cut the sentence in two.
    return turns.handedOn(words);
  };

  const session: LiveVoiceSession = live.conversation.start(live.profile(), handOff, deviceId);

  const stayingOpen = createStayingOpen({
    quietMs: live.quietMs,
    maxMs: parts.maxMs,
    hardMaxMs: parts.hardMaxMs,
    claudeAsked: () => claudeAsked,
    speaking,
    working: () => answers.size > 0,
    lastHeardAt: () => lastHeardAt,
    close: closeSoftly,
    closeWhenDone: (reason) => void closeWhenDone(reason),
    tell,
    step,
    now,
  });

  const talking = conductor.enter(deviceId, "talking");
  live.log(`conversation started on ${name()}`);

  // What the live voice writes down: the user's words, and its own as it says them.
  let speaker: "user" | "assistant" | undefined;
  /** What the user said that isn't in the log yet: it goes in once their line is over. */
  let unlogged = "";
  let replied = false;
  const stopTranscripts = session.onTranscript((update) =>
    update.speaker === "user" ? userSaid(update.text) : liveSaid(update.text),
  );

  if (openedBy?.confirm === true) {
    confirm(openedBy.words);
  } else if (
    openedBy !== undefined &&
    session.hear === undefined &&
    speaksToVarys(openedBy.words) &&
    trailsOff(openedBy.words)
  ) {
    // "Varys, could you take a photo of me and...": the user stopped in the middle of the
    // request and is likely to go on. Passed on now, Claude would answer the half of it ("I only
    // caught…") while they still talk. The words start the turn instead, the rest joins them
    // as the live voice hears it, and the turn ends as any other does.
    step("the user trailed off: Varys waits for the rest");
    userSaid(openedBy.words);
  } else if (
    openedBy !== undefined &&
    session.hear === undefined &&
    speaksToVarys(openedBy.words)
  ) {
    // "Varys, could you…", "Varys, how are you?": Varys already heard what the user said, so
    // it goes on at once, rather than after the live voice has heard it again and handed it on.
    inBackground(passOn(openedBy.words), "passing on what opened the conversation");
  } else if (openedBy !== undefined) {
    // The live voice hears the user's words as they said them, from a moment before.
    if (session.hear !== undefined) session.hear(openedBy.words);
    else for (const piece of openedBy.audio) session.sendAudio(piece);
  }

  void session.ended.then(() => {
    over = true;
    stayingOpen.stop();
    stopTranscripts();
    // Varys closing it stops Claude's work. The live voice going away by itself, e.g. its
    // connection dropping, doesn't: Claude's answer is still said, in Varys's own voice.
    if (closedBecause !== undefined) stopAnswers();
    // An answer that goes on is said in turn, like any other message: the device no longer
    // works for a conversation that is gone, so "Hey Varys" opens a new one there.
    for (const release of workingHolds) release();
    workingHolds.clear();
    userMayBeDone();
    turns.close();
    fillers.close();
    logHeard();
    parts.onEnded();
    talking();
    if (softClose && live.closingTone !== undefined) playTone(live.closingTone);
    live.log(`conversation ended (${endedBecause()})`);
    live.onClose?.(deviceId);
    explainVoiceDown();
  });

  /**
   * The live voice went away by itself, e.g. it couldn't reach OpenAI: without a word the user
   * would talk on to nobody, so Varys says why it can't hear them.
   */
  function explainVoiceDown(): void {
    const reason = session.endReason;
    if (closedBecause !== undefined || reason === undefined || live.voiceDown === undefined) return;
    inBackground(
      live.voiceDown(reason).then((line) => {
        if (line !== undefined && line !== "") tell(line);
      }),
      "saying why Varys can't hear",
    );
  }

  /** The user's words came in. */
  function userSaid(text: string): void {
    if (speaker !== "user" && speaking()) step("the user talked over Varys");
    speaker = "user";
    lastHeardAt = now();
    unlogged += text;
    const turn = turns.heard(text);
    fillers.userSaid(turn.text);
    stayingOpen.restart("heard");
  }

  /** The live voice's own words came in, as it says them. */
  function liveSaid(text: string): void {
    if (fillers.quiet()) return;
    if (!replied) {
      replied = true;
      step("Varys starts replying");
    }
    if (speaker !== "assistant") logHeard();
    speaker = "assistant";
    const turn = turns.open ?? turns.last;
    fillers.liveSaid(text, turn);
    if (turn !== undefined && turn.fate === undefined) turn.reply += text;
  }

  /** What the user said goes in the log once their line is over. */
  function logHeard(): void {
    const text = unlogged.trim();
    unlogged = "";
    if (text !== "") detail(`${name()} heard: "${text}"`, { kind: "heard" });
  }

  /** When the user last spoke: their last close speech, or else their last words heard. */
  function userStoppedAt(): number | undefined {
    return lastCloseAt() ?? lastHeardAt;
  }

  /**
   * Once `speech` has been said, traces when each step of it came after the user stopped
   * talking, to see where the time to answer goes: e.g. the first sentence going to the voice,
   * and its first sound going to the speaker.
   */
  function traceTiming(
    who: string,
    stoppedAt: number | undefined,
    speech: Speech,
    before: [string, number][] = [],
  ): void {
    if (stoppedAt === undefined) return;
    void speech.done.then(() => {
      const marks = speech.marks();
      if (marks.audio === undefined) return;
      const steps: [string, number | undefined][] = [
        ...before,
        ["words", marks.text],
        ["sentence ready", marks.sentence],
        ["sound", marks.audio],
      ];
      const shown = steps
        .filter((mark): mark is [string, number] => mark[1] !== undefined && mark[1] >= stoppedAt)
        .map(([what, at]) => `${what} +${((at - stoppedAt) / 1000).toFixed(1)}s`);
      detail(`timing of ${who}, from when the user stopped: ${shown.join(", ")}`);
    });
  }

  /**
   * Says Varys's own words, word for word, in its one voice, after whatever is being said on
   * the device. The live voice keeps quiet, so it doesn't add its own version.
   */
  function tell(text: string, options: { queued?: boolean } = {}): Speech {
    fillers.hush();
    const speech = live.startSpeech(deviceId, options);
    speech.end(text);
    return speech;
  }

  /**
   * Lets `work` run on without anyone waiting for it. Should it fail, that is logged: a step
   * that throws must not take Varys down with it.
   */
  function inBackground(work: Promise<unknown>, what: string): void {
    work.catch((error: unknown) => live.log(`${what} failed: ${errorMessage(error)}`));
  }

  // Staying open and closing.

  function closeBecause(reason: string): void {
    closedBecause ??= reason;
    void session.close();
  }

  /** Closes it with the closing tone, since Varys decided the user is done. */
  function closeSoftly(reason: string): void {
    if (closedBecause === undefined) softClose = true;
    closeBecause(reason);
  }

  /**
   * Closes once Varys has finished what it is saying and Claude what it is doing, e.g. after
   * "thanks Varys" or once the user left. A new request in the meantime keeps it open.
   */
  async function closeWhenDone(reason: string): Promise<void> {
    if (closing !== undefined) return;
    closing = reason;
    const since = now();
    await playedOut(speaking());
    while (answers.size > 0 && closing === reason) {
      await Promise.race([...answers].map((spoken) => spoken.done));
    }
    // The user may go on over "Okay, talk soon.": what they say is heard out first, and a new
    // request keeps the conversation open.
    for (let waited = 0; userTalking() && closing === reason && waited < maxSayMs; ) {
      await pause(pollMs);
      waited += pollMs;
    }
    if (closing !== reason) return;
    // The camera can miss someone at a desk; the user talking meanwhile says they are there.
    if (reason === sawLeave && (lastHeardAt ?? 0) > since) {
      closing = undefined;
      detail("the user spoke after the camera saw nobody, so the conversation stays open");
      return;
    }
    closeSoftly(reason);
  }

  /**
   * Resolves once the device has started and finished saying what Varys is saying: a reply
   * already playing finishes first. The speaker says whether it plays only when asked.
   */
  async function playedOut(wasSpeaking: boolean): Promise<void> {
    let waited = 0;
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
  }

  /** The user is in the middle of saying something: on a turn, or close speech just now. */
  function userTalking(): boolean {
    return turns.open !== undefined || talkedWithin(lastCloseAt(), now(), midSpeechMs);
  }

  /** Why it ended, and when each side last spoke, so a close mid-request shows. */
  function endedBecause(): string {
    const reason = closedBecause ?? session.endReason ?? "closed";
    const ago = (at: number | undefined) =>
      at === undefined ? "never" : `${Math.round((now() - at) / 1000)}s ago`;
    return `${reason}; Varys last spoke ${ago(lastSaidAt)}, the user ${ago(lastHeardAt)}`;
  }

  // What happens to what the user says.

  /** The user is done with a turn: Varys decides what to do with what they said. */
  async function endOfTurn(turn: Turn): Promise<void> {
    const words = turn.text.trim();
    const decide = (fate: "taken" | "let go") => {
      turn.fate = fate;
      turns.decided(turn);
    };
    if (words === "") {
      decide("let go");
      afterFalseStart();
      return;
    }
    const decision = decideTurn(turn, {
      asking: conductor.state(deviceId) === "asking",
      user: () => saidByUser(turn),
      claudeAsked,
      answeredJustNow: lastSaidAt !== undefined && now() - lastSaidAt < acknowledgeMs,
      vouched: turn.vouched,
      canTell: hearing !== undefined,
      working: routing > 0 || [...answers].some((answer) => answer.running),
      talking:
        speaking() ||
        answers.size > 0 ||
        (stoppedAt !== undefined && now() - stoppedAt < stopWindowMs),
      watching: live.watching?.active() === true,
      confirming: pending !== undefined,
    });
    switch (decision.act) {
      case "let go":
        // Varys stays quiet about the words, and the live voice forgets them too: kept, they
        // would go out at the front of the next request.
        decide("let go");
        step(`stayed quiet about "${words}": ${decision.why}`);
        session.forget?.();
        fillers.release();
        afterFalseStart();
        return;
      case "answer":
        // An agent asked the user something: the answer went to it alone.
        decide("taken");
        step(`kept "${words}" from going anywhere else: it answers an agent's question`);
        session.forget?.();
        fillers.release();
        return;
      case "listen":
        // Called by name: the live voice's "Yes?" may be said, and Varys waits for more.
        decide("taken");
        step(`heard "${words}": Varys listens`);
        session.forget?.();
        fillers.release();
        return;
      case "goodbye":
        decide("taken");
        session.forget?.();
        tell(goodbyeReply);
        void closeWhenDone(saidGoodbye);
        return;
      case "stop":
        // "Stop" while Claude works, though the live voice only said it stops.
        decide("taken");
        session.forget?.();
        live.stopSpeaking?.(deviceId);
        stopAnswers();
        fillers.stop();
        unheard = undefined;
        stoppedAt = undefined;
        live.log("stopped the agent's task, as the user asked");
        if (!turn.acked) tell(stoppedReply);
        return;
      case "hold":
        // "Wait", "hold on": Varys stops talking and listens, and Claude's work goes on.
        decide("taken");
        session.forget?.();
        fillers.release();
        stopTalking();
        unheard = undefined;
        stoppedAt = undefined;
        live.log(`stopped talking, as the user said "${words}"`);
        return;
      case "end watch": {
        // "I'm done", "how was it?": what Varys watches is over, and Claude answers with what
        // it saw, instead of waiting out the time it asked for.
        const ended = live.watching?.end(`the user said "${words}"`) ?? 0;
        if (ended > 0) live.log(`stopped watching, as the user said "${words}"`);
        await takeOver(turn, words, { steering: true });
        return;
      }
      case "note": {
        // "These are this week's invoices" while the user shows Varys a task: kept with what
        // Varys sees, at the moment it was said, and the agent reads it when the watch is over.
        if ((live.watching?.note(words) ?? 0) === 0) {
          // The watch ended as they spoke: the words go on as any others would.
          await takeOver(turn, words);
          return;
        }
        decide("taken");
        session.forget?.();
        fillers.release();
        step(`kept "${words}" with what Varys is watching`);
        return;
      }
      case "confirm": {
        // The answer to "Was that for me?".
        decide("taken");
        session.forget?.();
        const reply = await handle(words);
        if (reply !== "" && !turn.acked) tell(reply);
        return;
      }
      case "take":
        if (!turn.handedOn) step(`Varys passes on "${words}": ${decision.why}`);
        await takeOver(turn, words);
        return;
    }
  }

  /**
   * Whether the user said a turn's words, or a TV, music or someone else did: their voice, or
   * close speech, was heard while they were said. The words reach the live voice's transcript a
   * moment after they were heard, so a little before the turn counts too.
   */
  function saidByUser(turn: Turn): HeardUser {
    if (turn.vouched) return { heard: true, why: "it opened the conversation" };
    if (hearing === undefined) return { heard: true, why: "nothing tells voices apart here" };
    return hearing.userSince(turn.startedAt - heardBeforeMs);
  }

  /**
   * Varys passes on the words of the user's turn, whether or not the live voice handed them on.
   * A hand-off of the same words that comes late after all is let go.
   */
  async function takeOver(turn: Turn, words: string, options: HandleOptions = {}): Promise<void> {
    turn.fate = "taken";
    taken = { words, at: now() };
    session.forget?.();
    // The live voice's "On it." about it, if any, can be said now.
    fillers.release();
    const reply = await handle(words, options);
    if (reply !== "") {
      tell(reply);
      offerUnheard();
    }
    turns.decided(turn);
  }

  /**
   * Decides what to do with what the user said, and resolves with what Varys says back itself:
   * "" when it says nothing, e.g. because Claude answers.
   */
  async function handle(heard: string, options: HandleOptions = {}): Promise<string> {
    let words = heard;
    if (pending !== undefined) {
      const asked = pending;
      pending = undefined;
      stayingOpen.shorten(undefined);
      const reply = parseApproval(words);
      if (reply === "deny") {
        step("the user said it wasn't for Varys");
        void closeWhenDone("the user said it wasn't for Varys");
        return "Okay.";
      }
      if (reply === "allow") {
        step("the user said it was for Varys");
        words = asked;
      }
    }
    if (unheard !== undefined) {
      if (unheard.offered) {
        const offered = unheard.text;
        unheard = undefined;
        if (parseApproval(words) === "allow") {
          step("saying the answer the user talked over, as they asked");
          return offered;
        }
      } else if (saysHold(words)) {
        unheard = undefined;
      }
    }
    if (options.steering !== true && saysGoodbye(words)) {
      void closeWhenDone(saidGoodbye);
      return goodbyeReply;
    }
    // Something new to do after "that's all": the user isn't done after all.
    if (closing === saidGoodbye) closing = undefined;
    if (live.onStartFresh !== undefined && asksFreshStart(words)) {
      inBackground(freshStart(), "starting fresh");
      return "Okay, starting fresh.";
    }
    // Said over Claude's answer, which already stopped: "stop" stops the task too, and "wait"
    // only wanted it quiet, so Varys listens.
    if (stoppedAt !== undefined && now() - stoppedAt < stopWindowMs && saysHold(words)) {
      stoppedAt = undefined;
      if (!saysStop(words)) {
        step(`stayed quiet after "${words}": the user only wanted Varys to stop talking`);
        return "";
      }
      stopAnswers();
      live.log("stopped the agent's answer, as the user asked");
      return stoppedReply;
    }
    const release = stayingOpen.hold();
    let answered = false;
    try {
      const stopsBefore = stops;
      routing += 1;
      let routed: Routed;
      try {
        // Other words still on their way count as work, so "stop" stops them.
        routed = await live.route(words, { working: answers.size > 0 || routing > 1, deviceId });
      } finally {
        routing -= 1;
      }
      // The user stopped Claude while the words were on their way: they don't start it now.
      if (stops !== stopsBefore && "answer" in routed) {
        live.log(`didn't hand "${words}" to the agent: the user stopped it first`);
        return "";
      }
      if ("stop" in routed) {
        stopAnswers();
        live.log("stopped the agent's task, as the user asked");
        answered = true;
        return stoppedReply;
      }
      if ("say" in routed) {
        step(routed.say === "" ? "nothing to say back" : `Varys replies: ${routed.say}`);
        answered = routed.say !== "";
        return routed.say;
      }
      // It closed while the words were on their way, e.g. as Varys stops or the device goes:
      // Claude isn't started on them, as its answer would go to a conversation that is gone.
      if (over) {
        live.log(`didn't hand "${words}" to the agent: the conversation closed first`);
        return "";
      }
      const busy = whileBusy(words, {
        working: answers.size > 0,
        sinceSaid: lastSaidAt === undefined ? undefined : now() - lastSaidAt,
        asked: claudeAsked || [...answers].some((answer) => answer.asks()),
        running: [...answers].some((answer) => answer.running),
      });
      // "Yeah" or "mm" while Claude works or just after its answer acknowledges it.
      if (busy === "acknowledgement") {
        step(`stayed quiet about "${words}": it sounded like an acknowledgement`);
        return "";
      }
      // "Actually, don't open a PR, just push the branch": the running request stops before it
      // does what the user took back, along with what they added to it, and Claude starts on
      // what they want now.
      if (busy === "replace") {
        stopAnswers("replaced");
        live.log("stopped the agent's task, as the user changed their mind");
      }
      // While Claude works, what the user adds joins that request: Claude reads it at its next
      // step and answers it with the rest, instead of a second run piling on.
      if (busy === "addition" && routed.steer?.(words) === true) {
        step(`added "${words}" to the request the agent is working on`);
        return "";
      }
      // A short bit while Claude works joins the request: passed on once Claude is done.
      if (busy === "addition" && shortAddition(words)) {
        extra.push(words);
        step(`kept "${words}" until the agent is done with the request`);
        return "";
      }
      claudeAsked = false;
      dropUnheard();
      inBackground(answer(routed.answer), "the agent's answer");
      return "";
    } catch (error) {
      live.log(`could not hand that on: ${errorMessage(error)}`);
      answered = true;
      return "Sorry, something went wrong there.";
    } finally {
      release(answered ? "answered" : "busy");
    }
  }

  /**
   * Passes on what the user said to Varys before the conversation opened, with a quick "On it."
   * if it was a request, and tells the live voice what was said, so it can follow the
   * conversation without hearing it again.
   */
  async function passOn(words: string): Promise<void> {
    lastHeardAt = now();
    detail(`${name()} heard: "${words}"`, { kind: "heard" });
    step("Varys passes it on itself, as it already heard it");
    fillers.hush();
    // "Varys, I think it was the other song" promises nothing: the agent decides what it needs.
    // The heard sound, where there is one, says what "On it." would.
    if (asksVarys(words) && !fillers.heardBySound()) fillers.acknowledged(tell(passingOn));
    session.inform?.(
      `${live.profile().userName} just said to you: "${words}". Varys has passed it on and the answer will be said out loud. Say nothing about it.`,
    );
    const reply = await handle(words);
    if (reply !== "") tell(reply);
  }

  /**
   * Asks "Was that for me?" about words heard without the wake word, in a conversation opened
   * just to ask. The answer is the user's next turn: yes passes the words on, no closes the
   * conversation, and without an answer it closes soon.
   */
  function confirm(words: string): void {
    pending = words;
    // Varys keeps the words until the user says: the live voice hands on only the answer.
    session.forget?.();
    stayingOpen.shorten({ ms: confirmMs, reason: `nobody answered "${wasThatForMe}"` });
    stayingOpen.restart();
    detail(`asking "${wasThatForMe}" on ${name()}`);
    session.inform?.(
      `${live.profile().userName} just said "${words}" near you, without saying your name. You are asking whether it was meant for you. If they say yes, hand it on; if not, just say okay.`,
    );
    tell(wasThatForMe);
  }

  /** What the user added while Claude worked, passed on as one turn once it is done. */
  async function passOnExtra(): Promise<void> {
    const words = extra.splice(0).join(" ").trim();
    if (words === "" || over) return;
    if (!enoughToAdd(words)) {
      step(`let go of "${words}", said while the agent worked: too little to act on`);
      return;
    }
    step(`passing on "${words}", said while the agent worked`);
    const reply = await handle(words);
    if (reply !== "") tell(reply);
  }

  /** Once Varys has confirmed it, ends the conversation and forgets Claude's context. */
  async function freshStart(): Promise<void> {
    await playedOut(false);
    live.onStartFresh?.();
  }

  // Claude's answers.

  /** Runs Claude on the user's words and says its answer as it is written. */
  async function answer(run: TaskRun): Promise<void> {
    const handedAt = now();
    const release = stayingOpen.hold();
    const working = conductor.enter(deviceId, "working");
    workingHolds.add(working);
    live.log("handing it to the agent…");
    /** When the user last spoke for this request: a filler after it already let them know. */
    const heardAt = lastHeardAt ?? now();
    /** Claude's words have come: the working sound no longer fits. */
    let wordsCame = false;
    const busy = () => speaking() || talkedWithin(lastCloseAt(), now(), fillerQuietMs);
    // The user hears at once that Varys is on it, rather than silence until the working sound,
    // unless something already told them. Their turn is over, so only Varys's own voice waits.
    const acked = (fillers.ackedAt ?? Number.NEGATIVE_INFINITY) >= heardAt;
    if (!acked && !speaking() && fillers.heardBySound()) {
      step("played the heard sound: the agent has it");
    }
    const spoken = startSpokenAnswer({
      run,
      startSpeech: () => live.startSpeech(deviceId),
      onWords: () => {
        wordsCame = true;
        fillers.answerReady();
      },
      hush: () => fillers.hush(),
      userDone: whenUserDone,
      onWorked: () => {
        working();
        workingHolds.delete(working);
      },
      detail: step,
      log: live.log,
    });
    answers.add(spoken);
    traceTiming("the agent's answer", userStoppedAt(), spoken.speech, [
      ["handed to the agent", handedAt],
    ]);
    // Once, when Claude works a while before its words come: the work takes a while. Without
    // the sound, words say it, unless Varys already said it is on it.
    let workingTimer: NodeJS.Timeout | undefined;
    const due = () => {
      if (over || wordsCame || !spoken.running) return;
      if (busy()) {
        workingTimer = setTimeout(due, workingRetryMs);
        workingTimer.unref?.();
        return;
      }
      if (workingTone !== undefined) {
        step("plays the working sound: the agent works a while");
        playTone(workingTone);
      } else if ((fillers.ackedAt ?? Number.NEGATIVE_INFINITY) < heardAt) {
        step(`says while the agent works: "${workingLine}"`);
        fillers.acknowledged(tell(workingLine));
      }
    };
    workingTimer = setTimeout(due, workingSoundMs);
    workingTimer.unref?.();
    const said = await spoken.done;
    clearTimeout(workingTimer);
    answers.delete(spoken);
    // The live voice isn't told what Claude said: it reads such a note as something to say,
    // and says the answer again.
    const letGo = dropped.delete(spoken);
    // Nothing said after a move the user sees, such as scrolling, answered them: the
    // conversation stays open for the next one, as after words.
    const acted = said === "" && live.actedSince?.(handedAt) === true;
    if (letGo) {
      // Let go unheard: the user went on to something new.
    } else if (acted) {
      step("the agent did it without a word: the user sees it");
    } else if (said === "") {
      step("the agent had nothing to say");
    } else {
      lastSaidAt = now();
      claudeAsked = said.trim().endsWith("?");
    }
    release(said === "" && !acted ? "busy" : "answered");
    if (answers.size === 0) await passOnExtra();
    if (unheard === undefined || unheard.text === spoken.answer) return;
    // Claude found nothing to say to what the user said over its answer, e.g. them humming
    // along: the answer is still theirs to hear.
    if (said === "" && !acted && !letGo && !unheard.offered) afterFalseStart();
    // Claude answering what the user said over its answer knows that answer: nothing to offer.
    else unheard = undefined;
  }

  /**
   * Resolves once Varys may start saying Claude's answer: not while the user is in the middle of
   * saying something. Undefined when it may start now. It looks again as each piece of sound
   * comes from the microphone, which is when the microphone can tell, and as a turn ends.
   */
  function whenUserDone(): Promise<void> | undefined {
    const since = now();
    const done = () =>
      over ||
      answerNow({
        userTurnOpen: turns.open !== undefined,
        lastCloseAt: lastCloseAt(),
        now: now(),
        since,
      });
    if (done()) return undefined;
    step("the agent's answer waits: the user is talking");
    return new Promise((resolve) => {
      const goOn = () => {
        clearTimeout(atMost);
        waitingForUser.delete(check);
        if (!over) step("the user stopped: the agent's answer goes on");
        resolve();
      };
      const check = () => {
        if (done()) goOn();
      };
      // It waits this long at most, e.g. with a TV close by; talking over it still stops it.
      const atMost = setTimeout(goOn, userDoneMaxMs);
      atMost.unref?.();
      waitingForUser.add(check);
    });
  }

  /** Something changed that may say the user is done: Claude's answers waiting on it look again. */
  function userMayBeDone(): void {
    for (const check of [...waitingForUser]) check();
  }

  /**
   * The user went on to something new before Claude's earlier answer was said, e.g. it waited
   * for them to finish: said now, after it, the answer no longer fits ("Sure, what should I
   * copy?" once they have said it). It is let go, and Claude is told it wasn't said, so the
   * answer to what the user said now can carry what still matters.
   */
  function dropUnheard(): void {
    for (const spoken of answers) {
      const text = spoken.answer;
      if (spoken.running || spoken.heard() || text === undefined || text === "") continue;
      dropped.add(spoken);
      spoken.stop();
      step(`didn't say the agent's earlier answer "${text}": the user went on before it was said`);
      live.onUnsaid?.(text);
    }
  }

  /**
   * Stops Claude's work in progress and whatever it is saying. What the user added to that work
   * goes too: passed on once it stops, it would start Claude again. Words still on their way
   * don't start Claude once the user stopped it, but do once they only asked for something else.
   */
  function stopAnswers(why: "stopped" | "replaced" = "stopped"): void {
    if (why === "stopped") stops += 1;
    extra.length = 0;
    for (const spoken of answers) spoken.stop();
  }

  /**
   * What the user said over Claude's answer came to nothing: Varys let it go, or Claude had
   * nothing to say to it. The answer they talked over is offered, if it was lately.
   */
  function afterFalseStart(): void {
    if (unheard === undefined || now() - unheard.at > falseStartMs) return;
    offerUnheard();
  }

  /**
   * Once Varys has replied to what the user said over Claude's answer, asks whether to say that
   * answer. A yes says it; anything else lets it go.
   */
  function offerUnheard(): void {
    if (unheard === undefined || unheard.offered || answers.size > 0 || over) return;
    unheard.offered = true;
    detail("offering the answer the user talked over");
    tell(offerUnheardWords);
  }

  // The user talking over Claude's answer.

  /** Claude's answer is playing, so the live voice doesn't hear the microphone. */
  function claudeTalking(): boolean {
    return answers.size > 0 && speaking();
  }

  /**
   * Stops whatever Varys is saying on the device: Claude's answers, whose work goes on, a
   * filler, and anything else, such as a chat's news.
   */
  function stopTalking(): void {
    live.stopSpeaking?.(deviceId);
    // Claude's later words, if it is still working, are said once it has them.
    for (const spoken of answers) spoken.talkedOver();
    fillers.stop();
  }

  /** Stops Claude's answer, and the live voice hears what the user said over it. */
  function bargeIn(audio: Pcm16Mono16k[]): void {
    if (bargedIn) return;
    bargedIn = true;
    stoppedAt = now();
    for (const spoken of answers) {
      const cutOff = spoken.talkedOver();
      if (cutOff !== undefined) unheard = { text: cutOff, offered: false, at: now() };
    }
    fillers.stop();
    live.log("the user talked over Varys, so it stopped talking");
    for (const piece of audio) session.sendAudio(piece);
  }

  /**
   * A few words said over Claude's answer, too short to stop it at once: "stop" or "wait"
   * stops it, an acknowledgement like "okay, great" lets it go on.
   */
  async function interrupted(utterance: Utterance): Promise<void> {
    if (bargedIn || live.transcribe === undefined) return;
    let words: string;
    try {
      words = (await live.transcribe(joinPcm16(utterance.audio))).trim();
    } catch (error) {
      live.trace?.(`could not tell what was said over Varys: ${errorMessage(error)}`);
      return;
    }
    if (words === "" || over) return;
    if (!utterance.mine) {
      // Quiet or far, but maybe the user: only "stop" or "wait" stops Varys then, unless it is
      // Varys's own voice heard back.
      if (!saysHold(words)) return;
      if (echoes(words, saying())) {
        detail(`stayed quiet about "${words}", said over Varys: it was Varys's own voice`);
        return;
      }
      bargeIn(utterance.audio);
      return;
    }
    if (stopsAnswer(words)) {
      bargeIn(utterance.audio);
      return;
    }
    detail(`stayed quiet about "${words}", said over Varys: it sounded like an acknowledgement`);
  }

  /** What Varys is saying on the device now, as far as it has gone. */
  function saying(): string {
    return [
      ...[...answers].map((spoken) => spoken.speech.said()),
      live.saying?.(deviceId) ?? "",
    ].join(" ");
  }

  return {
    microphone(audio) {
      if (!claudeTalking()) {
        bargedIn = false;
        session.sendAudio(audio);
      } else if (bargedIn) {
        session.sendAudio(audio);
      } else if (hearing !== undefined && bargesInNow(hearing, live.voice, now())) {
        // The user talks over Claude's answer: it stops, and the live voice hears them from
        // the start of what they said.
        bargeIn(hearing.current());
      }
      // Otherwise, while Claude's answer plays, the live voice doesn't hear it and answer it too.
      userMayBeDone();
    },
    heard(utterance) {
      if (claudeTalking() && (utterance.mine || mayCommand(utterance))) {
        inBackground(interrupted(utterance), "hearing what was said over Varys");
        return;
      }
      const learning = learnNext;
      if (
        learning !== undefined &&
        utterance.startedAt >= learning.from &&
        utterance.startedAt <= learning.until
      ) {
        // What the user asked right after "Hey Varys", unless Varys was talking.
        learnNext = undefined;
        if (!speaking()) hearing?.learn(utterance);
      }
    },
    ask(question, signal, asked) {
      // A voice that hears words rather than the microphone hears the answer the usual way.
      if (session.hear !== undefined || signal.aborted) return undefined;
      const release = stayingOpen.hold("answered");
      // The device is asking once the question is said: what the user says while it waits for
      // Varys to finish talking is no answer to it, and goes on as usual.
      let asking: ((lingerMs?: number) => void) | undefined;
      return askInConversation({
        question,
        signal,
        open: () => !over,
        speaking,
        say: (text) => {
          asking ??= conductor.enter(deviceId, "asking");
          return tell(text, { queued: false });
        },
        onTranscript: (handler) => session.onTranscript(handler),
        ended: session.ended,
        saidByUser: (wordsAt) => hearing?.userSince(wordsAt - heardBeforeMs),
        detail,
        now,
        asked,
      }).finally(() => {
        // Shortly after, a hand-off is still the live voice passing on that answer.
        asking?.(answerEchoMs);
        release();
      });
    },
    hush() {
      fillers.hush();
    },
    busy() {
      if (over) return false;
      if (turns.open !== undefined || stayingOpen.held) return true;
      // Claude asked the user something: their answer comes before anyone else's news.
      return (
        claudeAsked &&
        lastSaidAt !== undefined &&
        (lastHeardAt === undefined || lastHeardAt < lastSaidAt) &&
        now() - lastSaidAt < answerWaitMs
      );
    },
    left() {
      if (lastHeardAt !== undefined && now() - lastHeardAt < stillHereMs) {
        detail(
          "the camera saw nobody, but the user spoke just now, so the conversation stays open",
        );
        return;
      }
      void closeWhenDone(sawLeave);
    },
    close(reason) {
      closeBecause(reason);
    },
  };
}
