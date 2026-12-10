import { describe, expect, it } from "vitest";
import {
  answerNow,
  bargesIn,
  decideTurn,
  enoughToAdd,
  handedOnLate,
  liveReplyNow,
  saysNothing,
  shortAddition,
  stopsAnswer,
  stopsLiveReply,
  type TurnSituation,
  takeUnanswered,
  turnOver,
  type UnansweredSituation,
  whileBusy,
} from "../../src/conversation/turn-rules.js";

const now = 100_000;

describe("is the turn over", () => {
  const turn = { text: "check the build.", lastWordsAt: now, canTell: true, handedOn: false };

  it("waits for the words to settle and the microphone to hear the user stop", () => {
    // Words still coming in.
    expect(turnOver({ ...turn, now: now + 300, lastCloseAt: undefined })).toBe(false);
    // A breath after a sentence is not the end; a second and a half of quiet is.
    expect(turnOver({ ...turn, now: now + 1000, lastCloseAt: now - 200 })).toBe(false);
    expect(turnOver({ ...turn, now: now + 1400, lastCloseAt: now - 200 })).toBe(true);
  });

  it("waits longer after words that stop mid-sentence, as the user is likely thinking", () => {
    const unfinished = { ...turn, text: "check the build and" };
    expect(turnOver({ ...unfinished, now: now + 1800, lastCloseAt: now - 200 })).toBe(false);
    expect(turnOver({ ...unfinished, now: now + 2400, lastCloseAt: now - 200 })).toBe(true);
  });

  it("takes a hand-off of the live voice once the microphone agrees, not while the user talks", () => {
    const handed = { ...turn, handedOn: true };
    expect(turnOver({ ...handed, now: now + 200, lastCloseAt: now - 900 })).toBe(true);
    expect(turnOver({ ...handed, now: now + 200, lastCloseAt: now - 200 })).toBe(false);
    // A breath between two sentences of one thought isn't the end, though it was handed on.
    expect(turnOver({ ...handed, now: now + 700, lastCloseAt: now - 200 })).toBe(false);
    expect(turnOver({ ...handed, now: now + 800, lastCloseAt: now - 200 })).toBe(true);
  });

  it("gives a hand-off a moment for words still on their way, and no more", () => {
    const handed = { ...turn, handedOn: true, lastCloseAt: now - 2000 };
    expect(turnOver({ ...handed, now: now + 100 })).toBe(false);
    expect(turnOver({ ...handed, now: now + 200 })).toBe(true);
    expect(turnOver({ ...handed, now: now + 100, canTell: false })).toBe(false);
    expect(turnOver({ ...handed, now: now + 200, canTell: false })).toBe(true);
  });

  it("stops waiting on a microphone kept busy, e.g. by a TV close by", () => {
    expect(turnOver({ ...turn, now: now + 4400, lastCloseAt: now + 4300 })).toBe(false);
    expect(turnOver({ ...turn, now: now + 4500, lastCloseAt: now + 4400 })).toBe(true);
  });

  it("goes by the words alone where nothing hears the microphone", () => {
    const blind = { ...turn, canTell: false, lastCloseAt: undefined };
    expect(turnOver({ ...blind, now: now + 2000 })).toBe(false);
    expect(turnOver({ ...blind, now: now + 2500 })).toBe(true);
    expect(turnOver({ ...blind, now: now + 200, handedOn: true })).toBe(true);
  });

  it("waits 3 s where the turn model heard more coming, and as usual where it heard the end", () => {
    const handed = { ...turn, handedOn: true };
    const at = (ms: number) => ({ now: now + ms, lastCloseAt: now - 200 });
    expect(turnOver({ ...handed, finished: false, ...at(2700) })).toBe(false);
    expect(turnOver({ ...handed, finished: false, ...at(2800) })).toBe(true);
    // A sentence that sounds unfinished waits though its words end like one.
    expect(turnOver({ ...turn, finished: false, ...at(2400) })).toBe(false);
    expect(turnOver({ ...handed, finished: true, ...at(700) })).toBe(false);
    expect(turnOver({ ...handed, finished: true, ...at(800) })).toBe(true);
  });

  it("waits longer after words that trail off than after a sentence", () => {
    const at = { ...turn, now: now + 1600, lastCloseAt: now };
    expect(turnOver({ ...at, text: "Check the build." })).toBe(true);
    expect(turnOver({ ...at, text: "Check the build and..." })).toBe(false);
  });
});

describe("what happens to the turn", () => {
  const close = { heard: true, why: "it was close to the device" };
  const situation: TurnSituation = {
    asking: false,
    user: () => close,
    claudeAsked: false,
    answeredJustNow: false,
    vouched: false,
    canTell: true,
    working: false,
    talking: false,
    watching: false,
    confirming: false,
  };
  const turn = { text: "check the build", handedOn: false, reply: "" };
  const far = { heard: false, why: "it sounded far away" };
  const someoneElse = { heard: false, why: "it wasn't your voice", other: true };

  it("passes on what the live voice handed on or promised, if the user said it", () => {
    expect(decideTurn({ ...turn, handedOn: true }, situation)).toEqual({
      act: "take",
      why: "the live voice handed it on",
    });
    expect(decideTurn({ ...turn, reply: "On it." }, situation)).toEqual({
      act: "take",
      why: "the live voice said it is on it",
    });
    expect(decideTurn({ ...turn, handedOn: true }, { ...situation, user: () => far })).toEqual({
      act: "let go",
      why: "it sounded far away",
    });
  });

  it("passes on the user's words the live voice answered itself: Claude gives every answer", () => {
    const answered = { ...turn, text: "what time is it", reply: "It's five." };
    expect(decideTurn(answered, situation).act).toBe("take");
  });

  it("gives an agent's question its answer, without checking whose voice it was", () => {
    let asked = false;
    const user = () => {
      asked = true;
      return close;
    };
    expect(decideTurn({ ...turn, text: "yes" }, { ...situation, asking: true, user })).toEqual({
      act: "answer",
    });
    expect(asked).toBe(false);
  });

  it("listens when only called by name, and says goodbye when the user is done", () => {
    expect(decideTurn({ ...turn, text: "Varys?" }, situation)).toEqual({ act: "listen" });
    expect(decideTurn({ ...turn, text: "thanks Varys, that's all" }, situation)).toEqual({
      act: "goodbye",
    });
    // A TV saying it doesn't end the conversation.
    expect(
      decideTurn({ ...turn, text: "that's all for tonight" }, { ...situation, user: () => far }),
    ).toEqual({ act: "let go", why: "it sounded far away" });
  });

  it("stops Claude on 'stop' while it works, though the live voice only replied", () => {
    const stop = { ...turn, text: "Okay, stop.", reply: "Okay, stopping." };
    expect(decideTurn(stop, { ...situation, working: true })).toEqual({ act: "stop" });
  });

  it("stops on 'stop' or 'wait' said from afar, but not in someone else's voice", () => {
    // Tonight's "Stop", too quiet and short to tell, while Varys was about to answer.
    const stop = { ...turn, text: ". Stop" };
    const fromAfar = { ...situation, user: () => far };
    expect(decideTurn(stop, { ...fromAfar, working: true })).toEqual({ act: "stop" });
    expect(decideTurn({ ...stop, handedOn: true }, { ...fromAfar, working: true })).toEqual({
      act: "stop",
    });
    expect(decideTurn(stop, { ...fromAfar, talking: true })).toEqual({ act: "stop" });
    expect(decideTurn({ ...turn, text: "Wait." }, { ...fromAfar, working: true })).toEqual({
      act: "hold",
    });
    expect(decideTurn(stop, { ...situation, user: () => someoneElse, talking: true })).toEqual({
      act: "let go",
      why: "it wasn't your voice",
    });
    // With nothing to stop, "stop" is only words.
    expect(decideTurn(stop, fromAfar).act).toBe("let go");
  });

  it("ends a watch on 'I'm done' or 'how was it?', even from the floor, and not as a goodbye", () => {
    const watching = { ...situation, watching: true, working: true, user: () => far };
    expect(decideTurn({ ...turn, text: "Uff. I'm done", handedOn: true }, watching)).toEqual({
      act: "end watch",
    });
    expect(decideTurn({ ...turn, text: "] How was it Claude" }, watching)).toEqual({
      act: "end watch",
    });
    expect(decideTurn({ ...turn, text: "I'm done" }, { ...watching, user: () => close })).toEqual({
      act: "end watch",
    });
    expect(
      decideTurn({ ...turn, text: "I'm done" }, { ...watching, user: () => someoneElse }).act,
    ).toBe("let go");
    // Not watching, "I'm done" is a goodbye as before.
    expect(decideTurn({ ...turn, text: "I'm done" }, situation)).toEqual({ act: "goodbye" });
  });

  it("keeps what the user says while being shown a task with the watch, until they're done", () => {
    const watching = { ...situation, watching: true, working: true };
    // Talking Varys through it, even what sounds like a request, stays with the watch.
    expect(decideTurn({ ...turn, text: "These are the agency's invoices." }, watching)).toEqual({
      act: "note",
    });
    expect(
      decideTurn({ ...turn, text: "Now I drag it into this folder", handedOn: true }, watching),
    ).toEqual({ act: "note" });
    // Done, and what to do with it, ends the watch; so does Varys's name.
    expect(decideTurn({ ...turn, text: "Done, do this every Monday." }, watching)).toEqual({
      act: "end watch",
    });
    expect(
      decideTurn({ ...turn, text: "Varys, do this whenever an invoice comes in" }, watching),
    ).toEqual({ act: "end watch" });
    // "Stop" still stops, and someone else's words aren't kept.
    expect(decideTurn({ ...turn, text: "Stop." }, watching)).toEqual({ act: "stop" });
    expect(
      decideTurn({ ...turn, text: "Who wants tea?" }, { ...watching, user: () => someoneElse }).act,
    ).toBe("let go");
  });

  it("takes a yes or no as the answer to 'Was that for me?'", () => {
    const confirming = { ...situation, confirming: true };
    expect(decideTurn({ ...turn, text: "yes" }, confirming)).toEqual({ act: "confirm" });
    expect(decideTurn({ ...turn, text: "play jazz" }, confirming).act).toBe("take");
  });

  it("asks whose voice it was at most once a turn, since that runs a model", () => {
    let asked = 0;
    const user = () => {
      asked += 1;
      return far;
    };
    decideTurn({ ...turn, text: "that's all for tonight" }, { ...situation, user });
    expect(asked).toBe(1);
  });
});

describe("is it meant for Varys", () => {
  const close = { heard: true, why: "it was close to the device" };
  const situation: UnansweredSituation = {
    asking: false,
    user: () => close,
    claudeAsked: false,
    answeredJustNow: false,
    vouched: false,
    canTell: true,
  };

  it("takes the user's own close speech in a conversation, off any word list", () => {
    expect(takeUnanswered("try to listen for a clap then", situation)).toEqual({
      take: true,
      why: "it was said close by, in the conversation",
    });
    const mine = { heard: true, why: "it was in your voice" };
    expect(
      takeUnanswered("you know the Varys project", { ...situation, user: () => mine }),
    ).toEqual({ take: true, why: "it was in your voice, in the conversation" });
  });

  it("lets go of sound from across the room, and of fillers", () => {
    const far = { heard: false, why: "it sounded far away" };
    expect(takeUnanswered("the vote is tomorrow", { ...situation, user: () => far })).toEqual({
      take: false,
      why: "it sounded far away",
    });
    expect(takeUnanswered("hmm", situation).take).toBe(false);
    expect(takeUnanswered("okay, cool", situation).take).toBe(false);
  });

  it("leaves an agent's answer to that agent, without checking whose voice it was", () => {
    let asked = false;
    const verdict = takeUnanswered("yes", {
      ...situation,
      asking: true,
      user: () => {
        asked = true;
        return close;
      },
    });
    expect(verdict.take).toBe(false);
    expect(asked).toBe(false);
  });

  it("takes a bare yes to Claude's question and a correction just after an answer", () => {
    expect(takeUnanswered("yes, do it", { ...situation, claudeAsked: true })).toEqual({
      take: true,
      why: "it answers the agent's question",
    });
    expect(
      takeUnanswered("it's actually the 18 Pro", { ...situation, answeredJustNow: true }),
    ).toEqual({ take: true, why: "it corrects what Varys said" });
  });

  it("without a way to tell voices apart, takes only what sounds like a request", () => {
    const blind = { ...situation, canTell: false };
    expect(takeUnanswered("the Republicans are going to lose", blind).take).toBe(false);
    expect(takeUnanswered("what's the weather tomorrow", blind).take).toBe(true);
    // Words that opened the conversation are the user's either way.
    expect(
      takeUnanswered("the Republicans are going to lose", { ...blind, vouched: true }).take,
    ).toBe(true);
  });

  it("knows the live voice handing on what Varys already passed on", () => {
    const taken = { words: "Varys, check the build it is late", at: now - 2000 };
    expect(handedOnLate(taken, "check the build", now)).toBe(true);
    expect(handedOnLate(taken, "play some jazz", now)).toBe(false);
    expect(handedOnLate(taken, "check the build", now + 10_000)).toBe(false);
    expect(handedOnLate(undefined, "check the build", now)).toBe(false);
  });

  it("sorts what is said while Claude works into acknowledgements, additions and requests", () => {
    const working = { working: true, sinceSaid: undefined, asked: false, running: true };
    expect(whileBusy("yeah, great", working)).toBe("acknowledgement");
    expect(whileBusy("and run the tests too", working)).toBe("addition");
    expect(whileBusy("play some jazz", { ...working, working: false, running: false })).toBe(
      "request",
    );
    // Just after an answer, "okay" acknowledges it, unless Claude asked something.
    const after = { working: false, sinceSaid: 5000, asked: false, running: false };
    expect(whileBusy("okay", after)).toBe("acknowledgement");
    expect(whileBusy("okay", { ...after, asked: true })).toBe("request");
    expect(whileBusy("okay", { ...after, sinceSaid: 60_000 })).toBe("request");
  });

  it("takes a change of mind while Claude works as a new request in place of the old one", () => {
    const working = { working: true, sinceSaid: undefined, asked: false, running: true };
    for (const words of [
      "actually don't open a pull request, just push the branch",
      "Actually, no, don't send it. Save it as a draft.",
      "No, instead push the branch",
      "Wait, cancel that and check the build",
      "Forget that, just push the branch",
      "Oh, never mind, check the build",
      "Scratch that, play some jazz",
    ]) {
      expect(whileBusy(words, working), words).toBe("replace");
    }
    for (const words of [
      "and make it blue",
      "actually also run the tests",
      "don't forget the tests",
      "no worries, take your time",
    ]) {
      expect(whileBusy(words, working), words).toBe("addition");
    }
    // Once Claude has stopped working, what the user says is a request of its own.
    expect(whileBusy("never mind, check the build", { ...working, running: false })).toBe(
      "request",
    );
  });

  it("keeps short additions for later and passes on only what adds up to something", () => {
    expect(shortAddition("it's called Ventura")).toBe(true);
    expect(shortAddition("and then also run the whole test suite")).toBe(false);
    expect(enoughToAdd("Ventura")).toBe(false);
    expect(enoughToAdd("it's Ventura")).toBe(true);
  });

  it("finds nothing to act on in fillers and acknowledgements", () => {
    for (const words of ["", "um", "Hmm.", "okay great", "Mhm.", "so, well"]) {
      expect(saysNothing(words)).toBe(true);
    }
    expect(saysNothing("play the next song")).toBe(false);
  });
});

describe("should Varys speak now", () => {
  const reply = {
    text: "On it.",
    turn: "taken" as const,
    complete: true,
    acked: false,
    lastCloseAt: undefined,
    now,
    since: now,
  };

  it("says the live voice's filler for a turn Varys took, once the user clearly stopped", () => {
    expect(liveReplyNow(reply)).toEqual({ say: true });
    expect(liveReplyNow({ ...reply, lastCloseAt: now - 1300 })).toEqual({ say: true });
    expect(liveReplyNow({ ...reply, lastCloseAt: now - 700 })).toEqual({ say: false, wait: true });
    // Its words still coming, or the turn not decided yet: it waits.
    expect(liveReplyNow({ ...reply, complete: false })).toEqual({ say: false, wait: true });
    expect(liveReplyNow({ ...reply, turn: "open" })).toEqual({ say: false, wait: true });
  });

  it("lets go of anything but a filler, as Claude gives every answer", () => {
    expect(liveReplyNow({ ...reply, text: "It's five o'clock." })).toEqual({
      say: false,
      wait: false,
      why: "the agent gives the answer",
    });
  });

  it("says one filler per request, and none about words Varys let go", () => {
    expect(liveReplyNow({ ...reply, acked: true }).say).toBe(false);
    expect(liveReplyNow({ ...reply, turn: "let go" }).say).toBe(false);
    expect(liveReplyNow({ ...reply, turn: "none" }).say).toBe(false);
  });

  it("drops a filler the user kept talking over", () => {
    const late = { ...reply, since: now - 3000, lastCloseAt: now - 200 };
    expect(liveReplyNow(late)).toEqual({
      say: false,
      wait: false,
      why: "the user didn't stop talking",
    });
  });

  it("holds Claude's answer while the user is in the middle of saying something", () => {
    const ready = { userTurnOpen: false, lastCloseAt: undefined, now, since: now };
    expect(answerNow(ready)).toBe(true);
    expect(answerNow({ ...ready, userTurnOpen: true })).toBe(false);
    expect(answerNow({ ...ready, lastCloseAt: now - 200 })).toBe(false);
    // Not forever, e.g. with a TV close by: talking over it still stops it.
    expect(answerNow({ ...ready, userTurnOpen: true, since: now - 4000 })).toBe(true);
  });

  it("stops talking for 'stop' or a real sentence, not for 'okay, great'", () => {
    expect(stopsLiveReply("stop")).toBe(true);
    expect(stopsLiveReply("no wait")).toBe(true);
    expect(stopsLiveReply("what about tomorrow then")).toBe(true);
    expect(stopsLiveReply("okay, great, thanks")).toBe(false);
    expect(stopsLiveReply("why")).toBe(false);
    expect(stopsAnswer("why")).toBe(true);
    expect(stopsAnswer("okay great")).toBe(false);
  });

  it("stops Claude's answer for a second of close speech, only in the user's voice once known", () => {
    const voiceNow = () => "other" as const;
    const talking = { talkingNow: true, voiceKnown: false, voiceNow };
    expect(bargesIn({ ...talking, closeSpeechMs: 500 })).toBe(false);
    expect(bargesIn({ ...talking, closeSpeechMs: 1000 })).toBe(true);
    expect(bargesIn({ ...talking, closeSpeechMs: 1000, voiceKnown: true })).toBe(false);
    expect(
      bargesIn({ ...talking, closeSpeechMs: 1000, voiceKnown: true, voiceNow: () => "user" }),
    ).toBe(true);
  });

  it("doesn't take the quiet end of the request as talking over its answer", () => {
    const voiceNow = () => "user" as const;
    expect(bargesIn({ closeSpeechMs: 2400, talkingNow: false, voiceKnown: true, voiceNow })).toBe(
      false,
    );
  });
});
