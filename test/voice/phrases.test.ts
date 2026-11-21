import { describe, expect, it } from "vitest";
import { callsVarys, namesVarys, saysGoodbye } from "../../src/conversation/attention.js";
import {
  acknowledges,
  asksFreshStart,
  changesMind,
  endsLikeSentence,
  nameSoundalikes,
  nameSpellings,
  saysDone,
  saysHold,
  saysOnlyFillers,
  saysStop,
  saysWrongChat,
  trailsOff,
  withoutLeadIn,
} from "../../src/voice/phrases.js";
import { withoutWakePhrase } from "../../src/voice/wake-phrase.js";

const capitalized = (word: string) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`;

describe("Varys's name", () => {
  it.each(nameSpellings)("is heard as %s everywhere a name is listened for", (spelling) => {
    const name = capitalized(spelling);
    expect(namesVarys(`${name}, play some jazz`)).toBe(true);
    expect(namesVarys(`thanks, ${name}`)).toBe(true);
    expect(callsVarys(`Hey ${name}?`)).toBe(true);
    expect(withoutWakePhrase(`Hey ${name}, play some jazz.`)).toBe("play some jazz.");
    expect(saysGoodbye(`thank you, ${name}`)).toBe(true);
    expect(saysStop(`${name}, stop`)).toBe(true);
    expect(withoutLeadIn(`${name}, could you play some jazz`)).toBe("play some jazz");
  });

  it.each(nameSoundalikes)("is heard as %s only when that is all that was said", (word) => {
    expect(callsVarys(`${capitalized(word)}?`)).toBe(true);
    expect(callsVarys(`Hey ${word}.`)).toBe(true);
    expect(namesVarys(`we talked about it, ${word}`)).toBe(false);
    expect(callsVarys(`I said ${word}`)).toBe(false);
  });
});

describe("stopping Varys", () => {
  it.each([
    "stop",
    "Stop.",
    "stop it",
    "Stop that!",
    "cancel",
    "Okay, cancel that.",
    "cancel the task",
    "never mind",
    "Nevermind.",
    "forget it",
    "Forget that.",
    "enough",
    "No, stop.",
    "Wait, never mind.",
    "Stop, please.",
    "Varys, stop now.",
    "No, that's the wrong one. Stop.",
  ])("'%s' stops what Varys says and the work behind it", (words) => {
    expect(saysStop(words)).toBe(true);
    expect(saysHold(words)).toBe(true);
  });

  it.each(["wait", "Hold on.", "no wait", "quiet", "Be quiet.", "shut up", "Shush!"])(
    "'%s' only stops what Varys says",
    (words) => {
      expect(saysHold(words)).toBe(true);
      expect(saysStop(words)).toBe(false);
    },
  );

  it.each([
    "stop the music",
    "don't stop the music",
    "wait, what about the tests?",
    "never mind the tests, check the build",
    "cancel my meeting",
    "I said stop it",
    "pause",
    "sorry",
    "",
  ])("'%s' asks for something else", (words) => {
    expect(saysStop(words)).toBe(false);
    expect(saysHold(words)).toBe(false);
  });
});

describe("being done with what Varys watches", () => {
  it.each([
    "I'm done",
    "Uff. I'm done",
    "Phew, I'm done now.",
    "done",
    "Okay, finished.",
    "That's it.",
    "That was the last one",
    "[sigh] How was it Claude",
    "] How was it Claude",
    "How was that?",
    "How did I do, Varys?",
    "Okay. How'd I do?",
    "How many did I do?",
    "What do you think?",
  ])("'%s' says the user is done, or asks how it went", (words) => {
    expect(saysDone(words)).toBe(true);
  });

  it.each([
    "I'm done with the email, send it",
    "How was the meeting with Anna yesterday?",
    "What do you think about the new design for the site?",
    "Done? Not yet, keep going",
    "one more",
    "",
  ])("'%s' isn't", (words) => {
    expect(saysDone(words)).toBe(false);
  });
});

describe("changing their mind", () => {
  it.each([
    "actually don't open a pull request, just push the branch",
    "Actually, no, don't send it. Save it as a draft.",
    "No, instead push the branch",
    "Wait, cancel that and check the build",
    "Forget that, just push the branch",
    "Oh, never mind, check the build",
    "Scratch that, play some jazz",
    "Sorry, change of plans, play some jazz",
  ])("takes the request back and asks for another: %s", (words) => {
    expect(changesMind(words)).toBe(true);
  });

  it.each([
    "never mind",
    "and make it blue",
    "actually also run the tests",
    "don't forget the tests",
    "no worries, take your time",
    "stop",
  ])("doesn't: %s", (words) => {
    expect(changesMind(words)).toBe(false);
  });
});

describe("words that went to the wrong chat", () => {
  it.each([
    "No, that was for you.",
    "no, that was for the home chat",
    "Wrong chat.",
    "Oops, wrong chat, Varys.",
    "No no, I meant you.",
    "That wasn't for the website.",
    "No, that was meant for Varys, not the website.",
    "Sorry, that was for my Varys chat",
    "Varys, that was for you",
  ])("are meant for Varys: %s", (words) => {
    expect(saysWrongChat(words)).toBe(true);
  });

  it.each([
    "send it to Contact One",
    "That was great",
    "That wasn't for long",
    "no, that was the wrong photo",
    "this is for you",
    "that was for my sister",
    "the wrong chat keeps answering me about the deploy",
  ])("aren't: %s", (words) => {
    expect(saysWrongChat(words)).toBe(false);
  });
});

describe("the small words", () => {
  it.each([
    "okay",
    "Okay, great.",
    "yeah",
    "Mhm.",
    "uh huh",
    "got it",
    "thank you",
    "I see",
    "wow",
  ])("'%s' acknowledges", (words) => {
    expect(acknowledges(words)).toBe(true);
  });

  it.each(["okay, play some jazz", "why", "stop", "wait", "um"])(
    "'%s' does more than acknowledge",
    (words) => {
      expect(acknowledges(words)).toBe(false);
    },
  );

  it.each(["Um.", "Hmm", "So…", "uh, well, like", "Er..."])("'%s' is only fillers", (words) => {
    expect(saysOnlyFillers(words)).toBe(true);
  });

  it.each(["um, play some jazz", "okay", "so what"])("'%s' is more than fillers", (words) => {
    expect(saysOnlyFillers(words)).toBe(false);
  });

  it.each([
    ["Okay Varys, can you play some jazz", "play some jazz"],
    ["So, um, could you check the build?", "check the build?"],
    ["and make it shorter", "make it shorter"],
    ["Okay, please tell it to stop", "tell it to stop"],
    ["Playlist, please", "Playlist, please"],
  ])("reads '%s' as '%s', without what leads up to it", (said, request) => {
    expect(withoutLeadIn(said)).toBe(request);
  });
});

describe("starting fresh", () => {
  it.each([
    "start fresh",
    "Let's start over",
    "clear the context",
    "new conversation",
    "forget this conversation",
    "reset the conversation",
  ])("'%s' starts fresh", (words) => {
    expect(asksFreshStart(words)).toBe(true);
  });

  it.each(["start the oven", "clear the table", "forget it"])("'%s' doesn't", (words) => {
    expect(asksFreshStart(words)).toBe(false);
  });
});

describe("how the words end", () => {
  it("tells words that end like a sentence by their punctuation, in any language", () => {
    expect(endsLikeSentence("Check the build.")).toBe(true);
    expect(endsLikeSentence("What time is it?")).toBe(true);
    expect(endsLikeSentence("Kolla bygget!")).toBe(true);
    expect(endsLikeSentence("今何時？")).toBe(true);
    expect(endsLikeSentence("check the build,")).toBe(false);
    expect(endsLikeSentence("check the build and")).toBe(false);
  });

  it("tells words that trail off, which don't end like a sentence", () => {
    expect(trailsOff("Varys, could you take a photo of me and...")).toBe(true);
    expect(trailsOff("change the song to…")).toBe(true);
    expect(trailsOff('"so I was thinking..."')).toBe(true);
    expect(trailsOff("Check the build.")).toBe(false);
    expect(trailsOff("Contact One ... S-Contact One")).toBe(false);
    expect(endsLikeSentence("Varys, could you take a photo of me and...")).toBe(false);
    expect(endsLikeSentence("change the song to…")).toBe(false);
  });
});
