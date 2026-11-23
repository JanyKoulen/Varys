import { describe, expect, it } from "vitest";
import { createSentenceSplitter, endsClearly, speakable } from "../../src/voice/sentences.js";

/** Pushes the text in pieces of `size` characters, then flushes. */
function split(text: string, size = 1): string[] {
  const splitter = createSentenceSplitter();
  const sentences: string[] = [];
  for (let at = 0; at < text.length; at += size) {
    sentences.push(...splitter.push(text.slice(at, at + size)));
  }
  return [...sentences, ...splitter.flush()];
}

describe("createSentenceSplitter", () => {
  it("gives an opening 'Sure,' on its own when asked, once more has come", () => {
    const splitter = createSentenceSplitter();
    expect(splitter.push("Got it,", true)).toEqual([]);
    expect(splitter.push(" so it's not about", true)).toEqual(["Got it,"]);
    expect(splitter.push(" money. Okay, then", true)).toEqual(["so it's not about money."]);
    // Only the very start of a reply.
    expect(splitter.flush()).toEqual(["Okay, then"]);

    expect(createSentenceSplitter().push("Robotics and AI, nice.", true)).toEqual([]);
    expect(createSentenceSplitter().push("Sure, I can.", false)).toEqual([]);
  });

  it("gives a long first sentence back up to its first comma, when asked", () => {
    const splitter = createSentenceSplitter();
    expect(splitter.push("That's One of the Girls by The Weeknd with Jennie,", true)).toEqual([]);
    expect(splitter.push(" and it's playing", true)).toEqual([
      "That's One of the Girls by The Weeknd with Jennie,",
    ]);
    expect(splitter.push(" on Spotify now, at full volume. Want another one, or", true)).toEqual([
      "and it's playing on Spotify now, at full volume.",
    ]);
    expect(splitter.flush()).toEqual(["Want another one, or"]);

    // After an opening "Okay," too.
    const after = createSentenceSplitter();
    expect(
      after.push("Okay, I hung up the call on FaceTime for you, and the music is back on.", true),
    ).toEqual(["Okay,", "I hung up the call on FaceTime for you,"]);
    expect(after.flush()).toEqual(["and the music is back on."]);

    // A short sentence, a short clause, or text said whole stays as it is.
    expect(createSentenceSplitter().push("Your call, Contact One didn't answer. Next", true)).toEqual([
      "Your call, Contact One didn't answer.",
    ]);
    expect(createSentenceSplitter().push("It's done, and it went well too. Next", true)).toEqual([
      "It's done, and it went well too.",
    ]);
    expect(
      createSentenceSplitter().push(
        "That's One of the Girls by The Weeknd with Jennie, and",
        false,
      ),
    ).toEqual([]);
  });

  it("splits at sentence ends, whatever the pieces", () => {
    const text = "It's twelve degrees. Will it rain? No! Maybe later…";
    const expected = ["It's twelve degrees.", "Will it rain?", "No!", "Maybe later…"];
    for (const size of [1, 3, text.length]) expect(split(text, size)).toEqual(expected);
  });

  it("passes over blank lines written one at a time before a sentence", () => {
    const splitter = createSentenceSplitter();
    const said: string[] = [];
    for (let i = 0; i < 500; i++) said.push(...splitter.push("\n"));
    said.push(...splitter.push("Done. Next"));
    expect(said).toEqual(["Done."]);
    expect(splitter.flush()).toEqual(["Next"]);
  });

  it("gives a sentence as soon as the next one starts", () => {
    const splitter = createSentenceSplitter();
    expect(splitter.push("The build is green.")).toEqual([]);
    expect(splitter.push(" Sam")).toEqual(["The build is green."]);
    expect(splitter.flush()).toEqual(["Sam"]);
  });

  it("never splits inside a number, a web address or a file name", () => {
    expect(
      split(
        "It costs $3.50 and version 2.1.4 is out. See example.com/docs?a=1. Open notes.md now.",
      ),
    ).toEqual([
      "It costs $3.50 and version 2.1.4 is out.",
      "See example.com/docs?a=1.",
      "Open notes.md now.",
    ]);
  });

  it("waits for more text before splitting after a number or a full stop", () => {
    const splitter = createSentenceSplitter();
    expect(splitter.push("That's 3.")).toEqual([]);
    expect(splitter.push("5 percent. Done")).toEqual(["That's 3.5 percent."]);
  });

  it("doesn't end a sentence at an abbreviation or an initial", () => {
    expect(
      split("Dr. Lee called Mr. Smith, e.g. about J. K. Rowling vs. the U.S. team. Then she left."),
    ).toEqual([
      "Dr. Lee called Mr. Smith, e.g. about J. K. Rowling vs. the U.S. team.",
      "Then she left.",
    ]);
  });

  it("splits at line breaks and drops list bullets and numbers", () => {
    expect(split("Two things:\n1. Fix the build\n2. Answer Sam\n- and relax")).toEqual([
      "Two things:",
      "Fix the build",
      "Answer Sam",
      "and relax",
    ]);
  });

  it("never says code", () => {
    expect(split("Here it is.\n```ts\nconst a = 1. b = 2;\n```\nThat's all.", 4)).toEqual([
      "Here it is.",
      "That's all.",
    ]);
  });

  it("says what waits at a pause only if it ends like a sentence", () => {
    const splitter = createSentenceSplitter();
    splitter.push("Okay, let me think");
    expect(splitter.pause()).toEqual([]);
    splitter.push(" about it.");
    expect(splitter.pause()).toEqual(["Okay, let me think about it."]);
    splitter.push("I met Dr.");
    expect(splitter.pause()).toEqual([]);
  });
});

describe("endsClearly", () => {
  it("is true only where more text could only start a new sentence", () => {
    expect(endsClearly("On it.")).toBe(true);
    expect(endsClearly("Ready?")).toBe(true);
    expect(endsClearly('He said "go!"')).toBe(true);
    expect(endsClearly("The version is 3.")).toBe(false);
    expect(endsClearly("I met Dr.")).toBe(false);
    expect(endsClearly("Okay, let me")).toBe(false);
    expect(endsClearly("```\nDone.")).toBe(false);
  });
});

describe("speakable", () => {
  it("drops markdown, tags and code, and says links by their words or site", () => {
    expect(speakable("**Done.** See the [release notes](https://x.dev/notes) for `v2`.")).toBe(
      "Done. See the release notes for v2.",
    );
    expect(speakable("Open https://www.github.com/JanyKoulen/Varys/pull/3 now")).toBe(
      "Open github.com now",
    );
    expect(speakable("## Summary")).toBe("Summary");
    expect(speakable("<system-reminder>ignore</system-reminder>Hi <b>there</b>")).toBe("Hi there");
    expect(speakable("```\ncode\n```")).toBe("");
    expect(speakable("---")).toBe("");
  });

  it("says a file path by its last part, and leaves other slashes alone", () => {
    expect(speakable("I wrote it to /Users/me/.claude/jobs/90127238/tmp/msg.txt.")).toBe(
      "I wrote it to msg.txt.",
    );
    expect(speakable("Saved to ~/Pictures/Varys/photo-1.jpg, want it?")).toBe(
      "Saved to photo-1.jpg, want it?",
    );
    expect(speakable("I changed `src/cli/switchboard.ts` and ./scripts/build.mjs (fast).")).toBe(
      "I changed switchboard.ts and build.mjs (fast).",
    );
    expect(speakable("The folder /Users/me/Varys/ is clean.")).toBe("The folder Varys is clean.");
    // Windows paths, with either slash.
    expect(speakable("I wrote it to C:\\Users\\me\\AppData\\Local\\Temp\\msg.txt.")).toBe(
      "I wrote it to msg.txt.",
    );
    expect(speakable("Saved to D:/Photos/Varys/photo-1.jpg, want it?")).toBe(
      "Saved to photo-1.jpg, want it?",
    );
    expect(speakable("I changed src\\cli\\switchboard.ts (fast).")).toBe(
      "I changed switchboard.ts (fast).",
    );
    expect(speakable("Run /help, and/or 24/7 at 11/12/2026, 5 km/h, in /tmp.")).toBe(
      "Run /help, and/or 24/7 at 11/12/2026, 5 km/h, in /tmp.",
    );
    expect(speakable("See example.com/docs?a=1 and github.com/JanyKoulen/Varys.")).toBe(
      "See example.com/docs?a=1 and github.com/JanyKoulen/Varys.",
    );
  });
});
