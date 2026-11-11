import { describe, expect, it } from "vitest";
import {
  afterTurn,
  bargesIn,
  enoughToAdd,
  handedOnLate,
  liveReplyNow,
  replyWait,
  saysNothing,
  saysStop,
  shortAddition,
  stopsAnswer,
  stopsLiveReply,
  takeUnanswered,
  type UnansweredSituation,
  unsaid,
  userDone,
  whileBusy,
} from "../../src/cli/turn-rules.js";

const now = 100_000;

describe("is the turn over", () => {
  it("gives the live voice a moment after the user paused, shorter once it said 'On it.'", () => {
    expect(replyWait("")).toBe(1000);
    expect(replyWait("Sure, what's up?")).toBe(1000);
    expect(replyWait("On it.")).toBe(1000);
  });

  it("waits while the microphone still hears close speech, but not forever", () => {
    expect(userDone(undefined, now, now)).toBe(true);
    expect(userDone(now - 1500, now, now)).toBe(true);
    expect(userDone(now - 300, now, now)).toBe(false);
    // A TV close by keeps the microphone busy: Varys stops waiting after four seconds.
    expect(userDone(now - 300, now, now - 4000)).toBe(true);
  });

  const turn = { text: "check the build", handedOn: false, replied: false, reply: "" };
  const calm = { working: false, confirming: false };

  it("leaves a turn the live voice handed on", () => {
    expect(afterTurn({ ...turn, handedOn: true }, calm)).toBe("handed on");
  });

  it("stops Claude on 'stop' while it works, though the live voice only replied", () => {
    const stop = { ...turn, text: "Okay, stop.", replied: true, reply: "Okay, stopping." };
    expect(afterTurn(stop, { ...calm, working: true })).toBe("stop");
    expect(afterTurn(stop, calm)).toBe("replied");
  });

  it("takes a yes or no as the answer to 'Was that for me?'", () => {
    expect(afterTurn({ ...turn, text: "yes" }, { ...calm, confirming: true })).toBe("confirm");
    expect(afterTurn({ ...turn, text: "play jazz" }, { ...calm, confirming: true })).toBe(
      "unanswered",
    );
  });

  it("tells unanswered, promised and answered turns apart", () => {
    expect(afterTurn(turn, calm)).toBe("unanswered");
    expect(afterTurn({ ...turn, replied: true, reply: "On it." }, calm)).toBe("promised");
    expect(afterTurn({ ...turn, replied: true, reply: "It's 5 pm." }, calm)).toBe("replied");
    // "Yes." only shows the live voice heard its name, not that it dealt with the request.
    const named = { ...turn, text: "It's actually the 18 Pro, Varys", replied: true };
    expect(afterTurn({ ...named, reply: "Yes." }, calm)).toBe("unanswered");
    expect(afterTurn({ ...turn, text: "Varys", replied: true, reply: "Yes?" }, calm)).toBe(
      "replied",
    );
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
      why: "it answers Claude's question",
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
    const rescued = { words: "Varys, check the build it is late", at: now - 2000 };
    expect(handedOnLate(rescued, "check the build", now)).toBe(true);
    expect(handedOnLate(rescued, "play some jazz", now)).toBe(false);
    expect(handedOnLate(rescued, "check the build", now + 10_000)).toBe(false);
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

  it("hears 'stop' at the end of what was said", () => {
    expect(saysStop("stop")).toBe(true);
    expect(saysStop("No, that's the wrong one. Stop.")).toBe(true);
    expect(saysStop("don't stop the music")).toBe(false);
  });
});

describe("should Varys speak now", () => {
  it("says the live voice's reply once the user stopped, a filler only once clearly stopped", () => {
    const reply = { reply: "It's five o'clock.", now, since: now };
    expect(liveReplyNow({ ...reply, lastCloseAt: undefined })).toBe("say");
    expect(liveReplyNow({ ...reply, lastCloseAt: now - 700 })).toBe("say");
    expect(liveReplyNow({ ...reply, lastCloseAt: now - 200 })).toBe("wait");
    const filler = { ...reply, reply: "Checking that." };
    expect(liveReplyNow({ ...filler, lastCloseAt: now - 700 })).toBe("wait");
    expect(liveReplyNow({ ...filler, lastCloseAt: now - 1300 })).toBe("say");
  });

  it("drops a filler the user kept talking over, but still says a real reply", () => {
    const late = { now, since: now - 3000, lastCloseAt: now - 200 };
    expect(liveReplyNow({ ...late, reply: "On it." })).toBe("drop");
    expect(liveReplyNow({ ...late, reply: "It's five o'clock." })).toBe("say");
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
    expect(bargesIn({ closeSpeechMs: 500, voiceKnown: false, voiceNow })).toBe(false);
    expect(bargesIn({ closeSpeechMs: 1000, voiceKnown: false, voiceNow })).toBe(true);
    expect(bargesIn({ closeSpeechMs: 1000, voiceKnown: true, voiceNow })).toBe(false);
    expect(bargesIn({ closeSpeechMs: 1000, voiceKnown: true, voiceNow: () => "user" })).toBe(true);
  });

  it("says only what came after the part the user talked over", () => {
    expect(unsaid("The build is", "The build is green.").trim()).toBe("green.");
    expect(unsaid("The build is green.", "The build is green.")).toBe("");
    expect(unsaid("Something else", "The build is green.")).toBe("The build is green.");
  });
});
