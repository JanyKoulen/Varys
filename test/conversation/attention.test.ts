import { describe, expect, it } from "vitest";
import {
  asksVarys,
  correctsVarys,
  forVarys,
  mayBeForVarys,
  saysGoodbye,
  speaksToVarys,
} from "../../src/conversation/attention.js";

const quietRoom = { busyRoom: false, recentlyTalked: false };

describe("forVarys", () => {
  it("answers words said to Varys by name, first or last", () => {
    for (const words of ["Varys, what's the weather?", "hey Varys play jazz", "thanks, Varys"]) {
      expect(forVarys(words, quietRoom).verdict).toBe("yes");
    }
    // Even with the TV on.
    expect(forVarys("Varys turn it down", { ...quietRoom, busyRoom: true }).verdict).toBe("yes");
  });

  it("takes a word speech-to-text makes of the name, set off by a comma, as the name", () => {
    for (const words of ["Paris, the music stopped. Why?", "Various, could you stop the music?"]) {
      expect(forVarys(words, { ...quietRoom, busyRoom: true }).verdict).toBe("yes");
    }
    for (const words of ["Paris is lovely in the spring", "We tried various ways to fix it"]) {
      expect(forVarys(words, quietRoom).verdict).toBe("no");
    }
  });

  it("doesn't take the name inside a sentence as talking to Varys", () => {
    expect(forVarys("I'm working on the Varys project", quietRoom)).toEqual({
      verdict: "no",
      reason: "it didn't sound like a question or a request",
    });
  });

  it("asks about a question or request it wasn't sure was for it", () => {
    for (const words of ["what's the weather", "can you pass the salt", "play some jazz"]) {
      expect(forVarys(words, quietRoom).verdict).toBe("unsure");
    }
  });

  it("reads past fillers with punctuation, as speech-to-text writes them", () => {
    for (const words of [
      "Okay, could you try? Do you remember about my internship?",
      "So... what's on my calendar",
      "Um, can you play something",
    ]) {
      expect(forVarys(words, quietRoom).verdict).toBe("unsure");
    }
    expect(forVarys("Okay, Varys, what's the weather", quietRoom).verdict).toBe("yes");
  });

  it("takes a request just after a conversation as more of it", () => {
    expect(forVarys("and is it raining", { ...quietRoom, recentlyTalked: true }).verdict).toBe(
      "yes",
    );
  });

  it("takes a question or request just after Varys said something as about it", () => {
    const justSpoke = { ...quietRoom, justSpoke: true, yourVoice: true };
    for (const words of [
      "About the railway email, what compensation and how do you qualify for it?",
      "Could you play the song?",
      "No, I meant the other one",
    ]) {
      expect(forVarys(words, justSpoke)).toEqual({
        verdict: "yes",
        reason: "it answered what Varys had just said",
      });
    }
    // A remark is still left alone, and so is anything over the TV.
    expect(forVarys("I was thinking like you always have it.", justSpoke).verdict).toBe("no");
    expect(forVarys("what compensation?", { ...justSpoke, busyRoom: true }).verdict).toBe("no");
    // In a voice Varys can't tell is the user's, it asks "Was that for me?" first.
    const anyVoice = { ...justSpoke, yourVoice: false };
    expect(forVarys("About the railway email, what compensation?", anyVoice).verdict).toBe(
      "unsure",
    );
    expect(forVarys("No, I meant the other one", anyVoice).verdict).toBe("unsure");
    expect(forVarys("could you play the song", anyVoice).verdict).toBe("unsure");
    expect(forVarys("could you play the song", { ...anyVoice, recentlyTalked: true }).verdict).toBe(
      "yes",
    );
    expect(forVarys("I was thinking like you always have it.", anyVoice).verdict).toBe("no");
    // Without Varys having spoken, a question without a request word stays a remark.
    expect(forVarys("About the railway email, what compensation?", quietRoom).verdict).toBe("no");
  });

  it("leaves statements, and anything said over the TV without the name, alone", () => {
    expect(forVarys("I'm going to make some tea", quietRoom).verdict).toBe("no");
    expect(forVarys("what's the weather", { ...quietRoom, busyRoom: true })).toEqual({
      verdict: "no",
      reason: "a TV or music was on, and it didn't name Varys",
    });
    expect(forVarys("  ", quietRoom).reason).toBe("nothing in it came through as words");
  });
});

describe("mayBeForVarys", () => {
  const quiet = { busyRoom: false, recentlyTalked: false };

  it("lets on what forVarys would answer or ask about", () => {
    expect(mayBeForVarys("Varys, what's the weather?", quiet)).toBe(true);
    expect(mayBeForVarys("Could you turn the music up?", quiet)).toBe(true);
    expect(mayBeForVarys("what compensation?", { ...quiet, justSpoke: true })).toBe(true);
  });

  it("takes words a small model makes of the name as the name", () => {
    for (const heard of [
      "Berries, play some jazz",
      "Barry's what's the weather tomorrow",
      "Okay fairies turn off the lights",
      "Thanks Veres",
      "OK very turn off the light",
      "Thanks very",
    ]) {
      expect(mayBeForVarys(heard, quiet), heard).toBe(true);
    }
  });

  it("takes a request after a word or two the name was misheard as", () => {
    expect(mayBeForVarys("There is could you check my email", quiet)).toBe(true);
    expect(mayBeForVarys("There is could you check my email", { ...quiet, busyRoom: true })).toBe(
      false,
    );
  });

  it("keeps everyday talk on the computer", () => {
    for (const heard of [
      "I think we should get pizza tonight.",
      "That show was very good.",
      "My brother is coming over on Saturday.",
      "The doctor said everything looks fine.",
      "Mom called while you were out.",
    ]) {
      expect(mayBeForVarys(heard, quiet), heard).toBe(false);
    }
  });
});

describe("asksVarys", () => {
  it("is a request or question put to Varys by name", () => {
    for (const words of [
      "Varys, could you help me with changing the song to single version of Last Christmas on Spotify?",
      "Hey Varys, what's the weather?",
      "Okay Varys play some jazz",
      "Could you turn the music down, Varys?",
    ]) {
      expect(asksVarys(words)).toBe(true);
    }
  });

  it("isn't small talk, a goodbye, just the name, or words that don't ask anything", () => {
    for (const words of [
      "Varys, how are you?",
      "Varys, that's all",
      "Varys",
      "Hey Varys",
      "Thanks, Varys",
      "Varys, I'm going to make some tea",
      "Could you pass the salt?",
    ]) {
      expect(asksVarys(words)).toBe(false);
    }
  });
});

describe("speaksToVarys", () => {
  it("is anything said to Varys by name besides a filler, small talk and goodbyes too", () => {
    for (const words of [
      "Varys, try to listen for a clap then",
      "Varys, you know about the Varys project, right?",
      "Okay Varys play some jazz",
      "Varys, I'm going to make some tea",
      "Varys, how are you?",
      "Bye Varys",
    ]) {
      expect(speaksToVarys(words)).toBe(true);
    }
  });

  it("isn't the name alone, a filler, or the name inside a sentence", () => {
    for (const words of [
      "Varys",
      "Hey Varys",
      "Varys, um",
      "Okay Varys, yeah",
      "Thanks, Varys",
      "I'm working on the Varys project",
      "Could you pass the salt?",
    ]) {
      expect(speaksToVarys(words)).toBe(false);
    }
  });
});

describe("correctsVarys", () => {
  it("hears the user putting Varys right", () => {
    for (const words of [
      "It's actually iPhone 18 Pro, with the new red",
      "No, I meant my liked songs",
      "Actually it was yesterday",
      "That's wrong, it's on Friday",
      "Not quite, the other one",
    ]) {
      expect(correctsVarys(words)).toBe(true);
    }
  });

  it("leaves other remarks alone", () => {
    for (const words of ["Mm, I see", "It's a classic", "Interesting", "I was wondering if"]) {
      expect(correctsVarys(words)).toBe(false);
    }
  });
});

describe("saysGoodbye", () => {
  it("hears the user being done", () => {
    for (const words of [
      "that's all",
      "Thanks Varys.",
      "thank you, Varys",
      "okay, that's it for now",
      "no that's all thanks",
      "bye",
      "Goodbye Varys!",
      "thank you, Veris",
    ]) {
      expect(saysGoodbye(words)).toBe(true);
    }
  });

  it("doesn't end on thanks alone, on a request that starts like a goodbye, or on 'sleep'", () => {
    for (const words of [
      "thanks",
      "great thanks",
      "that's it, make it blue",
      "is that all you found",
      "put the Mac to sleep",
      "I need to sleep",
      "remind me to go to sleep at eleven",
      // There is no sleep command: Claude answers these like anything else.
      "go to sleep, Varys",
      "you can stop listening now",
      "",
    ]) {
      expect(saysGoodbye(words)).toBe(false);
    }
  });
});
