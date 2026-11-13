import { parseApproval } from "../chats/approve.js";
import type { AudioChunk, HandOff, Pcm16Mono16k } from "../core/providers.js";
import { traceBlock } from "../core/trace.js";
import type { ActivityDetail } from "../server/activity.js";
import { type HeardUser, type Hearing, joinAudio, type Utterance } from "../voice/attention.js";
import { asksFreshStart, saysHold, saysStop } from "../voice/phrases.js";
import type { Speech } from "../voice/speech.js";
import { askInConversation } from "./agent-question.js";
import { asksVarys, saysGoodbye, speaksToVarys } from "./attention.js";
import type { Conductor } from "./conductor.js";
import { stoppedReply, type TaskRun } from "./conversation-router.js";
import { createFillers } from "./fillers.js";
import type { LiveVoiceParts, LiveVoiceSession } from "./live-voice.js";
import { type SpokenAnswer, startSpokenAnswer } from "./spoken-answer.js";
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
  shortAddition,
  stopsAnswer,
  talkedWithin,
  trailsOff,
  userDoneMaxMs,
  whileBusy,
} from "./turn-rules.js";
import { createTurnTaker, type Turn } from "./turn-taker.js";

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
/** What Varys says as it passes on a request it heard before the conversation opened. */
const passingOn = "On it.";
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

const minutes = (ms: number) => Math.round(ms / 60_000);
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
   * can't, e.g. with a voice that hears words rather than the microphone.
   */
  ask(question: string, signal: AbortSignal): Promise<string | undefined> | undefined;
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
  /** How long it stays open after Varys last answered; shorter while asking "Was that for me?". */
  let quietMs = live.quietMs;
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
  /** When Varys last spoke or worked for the user: what was heard after it is unanswered. */
  let answeredAt = now();
  let idle: NodeJS.Timeout | undefined;
  /** Past `maxMs`: it closes at the next pause instead of after the whole quiet time. */
  let windingDown = false;
  /** Hand-offs, answers and questions in progress; it stays open while there are any. */
  let delegating = 0;
  /** Claude's answers in progress, being worked on or said. */
  const answers = new Set<SpokenAnswer>();
  /** Claude's answers let go before they were heard, as the user went on to something new. */
  const dropped = new Set<SpokenAnswer>();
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
      restartIdle();
    },
    detail: step,
    log: live.log,
    now,
  });

  const turns = createTurnTaker({
    now,
    lastCloseAt,
    canTell: () => hearing !== undefined,
    vouchFirst: openedBy !== undefined && !openedBy.confirm,
    pollMs,
    onOver: (turn) => {
      if (over) return;
      void endOfTurn(turn);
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

  // Past `maxMs` it closes at the next pause, so the user isn't cut off in the middle of a
  // sentence or just after Varys asked something.
  const windDown = setTimeout(() => {
    windingDown = true;
    step(`past ${minutes(parts.maxMs)} minutes: the conversation closes at the next pause`);
    if (delegating === 0) restartIdle("busy");
  }, parts.maxMs);
  windDown.unref?.();
  const atLimit = `it reached the ${minutes(parts.hardMaxMs)} minute limit`;
  let limit = setTimeout(() => {
    if (answers.size === 0) {
      closeSoftly(atLimit);
      return;
    }
    // The live voice can go, but not with Claude's work: it closes once that is done.
    step("the time limit came while Claude was working, so it waits for Claude");
    void closeWhenDone(atLimit);
    limit = setTimeout(() => {
      if (answers.size > 0) tell("Sorry, that took too long, so I stopped it.");
      closeSoftly(`${atLimit}, and Claude was still working`);
    }, limitGraceMs);
    limit.unref?.();
  }, parts.hardMaxMs);
  limit.unref?.();

  const talking = conductor.enter(deviceId, "talking");
  live.log(`conversation started on ${name()}`);
  restartIdle();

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
    void passOn(openedBy.words);
  } else if (openedBy !== undefined) {
    // The live voice hears the user's words as they said them, from a moment before.
    if (session.hear !== undefined) session.hear(openedBy.words);
    else for (const piece of openedBy.audio) session.sendAudio(piece);
  }

  void session.ended.then(() => {
    over = true;
    stopTranscripts();
    stopAnswers();
    userMayBeDone();
    turns.close();
    fillers.close();
    logHeard();
    clearTimeout(idle);
    clearTimeout(windDown);
    clearTimeout(limit);
    parts.onEnded();
    talking();
    if (softClose && live.closingTone !== undefined) playTone(live.closingTone);
    live.log(`conversation ended (${endedBecause()})`);
    live.onClose?.(deviceId);
  });

  /** The user's words came in. */
  function userSaid(text: string): void {
    if (speaker !== "user" && speaking()) step("the user talked over Varys");
    speaker = "user";
    lastHeardAt = now();
    unlogged += text;
    const turn = turns.heard(text);
    fillers.userSaid(turn.text);
    restartIdle("heard");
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

  /** Why it ended, and when each side last spoke, so a close mid-request shows. */
  function endedBecause(): string {
    const reason = closedBecause ?? session.endReason ?? "closed";
    const ago = (at: number | undefined) =>
      at === undefined ? "never" : `${Math.round((now() - at) / 1000)}s ago`;
    return `${reason}; Varys last spoke ${ago(lastSaidAt)}, the user ${ago(lastHeardAt)}`;
  }

  /**
   * Starts the quiet timer again, once Varys has `answered` or while it is `busy` handing
   * something on. The user speaking (`heard`) restarts it too, so a long request with pauses
   * isn't cut off, but only for so long without Varys answering: the microphone also hears
   * music, TV and other people, which Varys stays quiet for, and which Claude may be handed
   * and say nothing to.
   */
  function restartIdle(why: "answered" | "heard" | "busy" = "answered"): void {
    // Once it has ended there is nothing left to close: a run finishing after that starts no
    // timer of its own.
    if (over) return;
    // Past the time limit it closes at the next pause, but a question Claude asked gets the
    // usual time for an answer.
    const quiet = windingDown && !claudeAsked ? Math.min(quietMs, windDownQuietMs) : quietMs;
    let wait = quiet;
    if (why === "answered") {
      answeredAt = now();
    } else {
      const latest = answeredAt + quiet + unansweredMs;
      if (why === "heard" && latest - now() <= 0) return;
      wait = Math.max(0, Math.min(wait, latest - now()));
    }
    clearTimeout(idle);
    idle = undefined;
    if (delegating > 0) return;
    idle = setTimeout(() => {
      if (pending !== undefined) {
        closeSoftly(`nobody answered "${wasThatForMe}"`);
        return;
      }
      if (windingDown) {
        // A long story can take longer to say than the pause: the pause starts once it ends.
        if (speaking()) {
          restartIdle();
          return;
        }
        closeSoftly(
          `it went quiet for ${Math.round(quiet / 1000)}s after the ${minutes(parts.maxMs)} minute mark`,
        );
        return;
      }
      closeSoftly(
        lastHeardAt !== undefined && now() - lastHeardAt < quiet
          ? `Varys didn't answer what it heard for ${Math.round((now() - answeredAt) / 1000)}s, so it was likely music, TV or other people`
          : `nobody spoke for ${Math.round(quiet / 1000)}s`,
      );
    }, wait);
    idle.unref?.();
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
      working: [...answers].some((answer) => answer.running),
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
        live.log("stopped Claude's task, as the user asked");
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
      quietMs = live.quietMs;
      // The live voice may pass on more than the answer, e.g. words it let pass before.
      const reply = parseApproval(turns.open?.text ?? words);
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
      void freshStart();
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
      live.log("stopped Claude's answer, as the user asked");
      return stoppedReply;
    }
    delegating += 1;
    restartIdle("busy");
    let answered = false;
    try {
      const routed = await live.route(words, { working: answers.size > 0, deviceId });
      if ("stop" in routed) {
        stopAnswers();
        live.log("stopped Claude's task, as the user asked");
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
        live.log(`didn't hand "${words}" to Claude: the conversation closed first`);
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
        stopAnswers();
        extra.length = 0;
        live.log("stopped Claude's task, as the user changed their mind");
      }
      // While Claude works, what the user adds joins that request: Claude reads it at its next
      // step and answers it with the rest, instead of a second run piling on.
      if (busy === "addition" && routed.steer?.(words) === true) {
        step(`added "${words}" to the request Claude is working on`);
        return "";
      }
      // A short bit while Claude works joins the request: passed on once Claude is done.
      if (busy === "addition" && shortAddition(words)) {
        extra.push(words);
        step(`kept "${words}" until Claude is done with the request`);
        return "";
      }
      claudeAsked = false;
      dropUnheard();
      void answer(routed.answer);
      return "";
    } catch (error) {
      live.log(`could not hand that on: ${(error as Error).message}`);
      answered = true;
      return "Sorry, something went wrong there.";
    } finally {
      delegating -= 1;
      restartIdle(answered ? "answered" : "busy");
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
    // "Varys, I think it was the other song" promises nothing: the agent decides what it needs.
    if (asksVarys(words)) {
      // The heard sound, where there is one, says what "On it." would.
      fillers.hush();
      if (!fillers.heardBySound()) fillers.acknowledged(tell(passingOn));
    } else fillers.hush();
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
    quietMs = confirmMs;
    restartIdle();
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
      step(`let go of "${words}", said while Claude worked: too little to act on`);
      return;
    }
    step(`passing on "${words}", said while Claude worked`);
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
    delegating += 1;
    restartIdle("busy");
    const working = conductor.enter(deviceId, "working");
    live.log("handing it to Claude…");
    /** When the user last spoke for this request: a filler after it already let them know. */
    const heardAt = lastHeardAt ?? now();
    /** Claude's words have come: the working sound no longer fits. */
    let wordsCame = false;
    const busy = () => speaking() || talkedWithin(lastCloseAt(), now(), fillerQuietMs);
    const spoken = startSpokenAnswer({
      run,
      startSpeech: () => live.startSpeech(deviceId),
      busy,
      fill: (line) => {
        if (over) return;
        // The working sound says it, in place of the words.
        if (workingTone !== undefined) {
          step(`didn't say "${line}" while Claude works: the working sound says it`);
          return;
        }
        if ((fillers.ackedAt ?? Number.NEGATIVE_INFINITY) >= heardAt) {
          step(`didn't say "${line}" while Claude works: Varys already said it is on it`);
          return;
        }
        step(`says while Claude works: "${line}"`);
        fillers.acknowledged(tell(line));
      },
      onWords: () => {
        wordsCame = true;
        fillers.answerReady();
      },
      hush: () => fillers.hush(),
      userDone: whenUserDone,
      onWorked: () => working(),
      detail: step,
      log: live.log,
      now,
    });
    answers.add(spoken);
    traceTiming("Claude's answer", userStoppedAt(), spoken.speech, [
      ["handed to Claude", handedAt],
    ]);
    // Once, when Claude works a while before its words come: the work takes a while.
    let workingTimer: NodeJS.Timeout | undefined;
    if (workingTone !== undefined) {
      const due = () => {
        if (over || wordsCame || !spoken.running) return;
        if (busy()) {
          workingTimer = setTimeout(due, workingRetryMs);
          workingTimer.unref?.();
          return;
        }
        step("plays the working sound: Claude works a while");
        playTone(workingTone);
      };
      workingTimer = setTimeout(due, workingSoundMs);
      workingTimer.unref?.();
    }
    const said = await spoken.done;
    clearTimeout(workingTimer);
    answers.delete(spoken);
    // The live voice isn't told what Claude said: it reads such a note as something to say,
    // and says the answer again.
    const letGo = dropped.delete(spoken);
    if (letGo) {
      // Let go unheard: the user went on to something new.
    } else if (said === "") {
      step("Claude had nothing to say");
    } else {
      lastSaidAt = now();
      claudeAsked = said.trim().endsWith("?");
    }
    delegating -= 1;
    restartIdle(said === "" ? "busy" : "answered");
    if (answers.size === 0) await passOnExtra();
    if (unheard === undefined || unheard.text === spoken.answer) return;
    // Claude found nothing to say to what the user said over its answer, e.g. them humming
    // along: the answer is still theirs to hear.
    if (said === "" && !letGo && !unheard.offered) afterFalseStart();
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
    step("Claude's answer waits: the user is talking");
    return new Promise((resolve) => {
      const goOn = () => {
        clearTimeout(atMost);
        waitingForUser.delete(check);
        if (!over) step("the user stopped: Claude's answer goes on");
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
      step(`didn't say Claude's earlier answer "${text}": the user went on before it was said`);
      live.onUnsaid?.(text);
    }
  }

  /** Stops Claude's work in progress and whatever it is saying. */
  function stopAnswers(): void {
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
      words = (await live.transcribe(joinAudio(utterance.audio))).trim();
    } catch (error) {
      live.trace?.(`could not tell what was said over Varys: ${(error as Error).message}`);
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
        void interrupted(utterance);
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
    ask(question, signal) {
      // A voice that hears words rather than the microphone hears the answer the usual way.
      if (session.hear !== undefined || signal.aborted) return undefined;
      delegating += 1;
      const asking = conductor.enter(deviceId, "asking");
      restartIdle();
      return askInConversation({
        question,
        signal,
        open: () => !over,
        speaking,
        say: (text) => tell(text, { queued: false }),
        onTranscript: (handler) => session.onTranscript(handler),
        ended: session.ended,
        saidByUser: (wordsAt) => hearing?.userSince(wordsAt - heardBeforeMs),
        detail,
        now,
      }).finally(() => {
        delegating -= 1;
        // Shortly after, a hand-off is still the live voice passing on that answer.
        asking(answerEchoMs);
        restartIdle();
      });
    },
    hush() {
      fillers.hush();
    },
    busy() {
      if (over) return false;
      if (turns.open !== undefined || delegating > 0) return true;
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
