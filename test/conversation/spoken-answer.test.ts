import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskRun } from "../../src/conversation/conversation-router.js";
import { type SpokenAnswerParts, startSpokenAnswer } from "../../src/conversation/spoken-answer.js";
import { type FakeSpeech, fakeSpeech } from "./speech-fixture.js";

/** Claude, working until the test says what it writes and when it is done. */
function fakeClaude() {
  let onText: (text: string) => void = () => {};
  let onTool: ((name: string, input?: string) => void) | undefined;
  let signal: AbortSignal | undefined;
  let finish: (answer: string) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const run: TaskRun = (text, abort, tool) => {
    onText = text;
    onTool = tool;
    signal = abort;
    return new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  };
  return {
    run,
    write: (text: string) => onText(text),
    tool: (name: string, input?: string) => onTool?.(name, input),
    finish: (answer: string) => finish(answer),
    fail: (error: Error) => fail(error),
    aborted: () => signal?.aborted === true,
  };
}

function setup(overrides: Partial<SpokenAnswerParts> = {}) {
  const claude = fakeClaude();
  const speeches: FakeSpeech[] = [];
  const filled: string[] = [];
  const details: string[] = [];
  const logs: string[] = [];
  const calls = { words: 0, hush: 0, worked: 0 };
  const spoken = startSpokenAnswer({
    run: claude.run,
    startSpeech: () => {
      const speech = fakeSpeech({ doneOnEnd: true });
      speeches.push(speech);
      return speech;
    },
    busy: () => false,
    fill: (line) => filled.push(line),
    onWords: () => {
      calls.words += 1;
    },
    hush: () => {
      calls.hush += 1;
    },
    userDone: () => undefined,
    onWorked: () => {
      calls.worked += 1;
    },
    detail: (line) => details.push(line),
    log: (line) => logs.push(line),
    now: Date.now,
    ...overrides,
  });
  return { spoken, claude, speeches, filled, details, logs, calls };
}

describe("Claude's spoken answer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says Claude's words as they are written, then the rest of its answer", async () => {
    const { spoken, claude, speeches, details, calls } = setup();
    claude.write("Done, ");
    expect(speeches[0]?.text).toBe("Done, ");
    expect(details).toEqual(["Claude's first words"]);
    expect(calls).toEqual({ words: 1, hush: 1, worked: 0 });
    claude.finish("Done, the issue is created.");
    expect(await spoken.done).toBe("Done, the issue is created.");
    expect(spoken.running).toBe(false);
    expect(spoken.answer).toBe("Done, the issue is created.");
    expect(calls.worked).toBe(1);
  });

  it("fills a long wait with a few words about what Claude is doing, until its own come", async () => {
    const { claude, filled } = setup();
    claude.tool("WebSearch", "weather lisbon");
    await vi.advanceTimersByTimeAsync(3000);
    expect(filled).toEqual(["Searching the web."]);
    claude.write("It's sunny.");
    claude.tool("WebFetch", "https://example.com");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(filled).toEqual(["Searching the web."]);
  });

  it("holds Claude's words while the user is in the middle of saying something", async () => {
    let userDone = () => {};
    const done = new Promise<void>((resolve) => {
      userDone = resolve;
    });
    const { claude, speeches } = setup({ userDone: () => done });
    claude.write("Sure, ");
    claude.write("on it.");
    expect(speeches[0]?.text).toBe("");
    userDone();
    await vi.advanceTimersByTimeAsync(0);
    expect(speeches[0]?.text).toBe("Sure, on it.");
  });

  it("never says the rest of Claude's words once the user talked over them", async () => {
    const { spoken, claude, speeches } = setup();
    claude.write("A full-time desk at Norrsken costs SEK 4");
    speeches[0]?.play();
    expect(spoken.talkedOver()).toBeUndefined();
    expect(speeches[0]?.stopped).toBe(true);
    // The rest of the sentence comes after the user talked: it is never said on its own.
    claude.write(",400 a month, plus VAT.");
    claude.finish("A full-time desk at Norrsken costs SEK 4,400 a month, plus VAT.");
    expect(await spoken.done).toBe("");
    expect(speeches[1]).toMatchObject({ text: "", ended: true });
    expect(spoken.answer).toBe("A full-time desk at Norrsken costs SEK 4,400 a month, plus VAT.");
  });

  it("says an answer of Claude's own that comes after the words the user cut into", async () => {
    const { spoken, claude, speeches } = setup();
    claude.write("Opening X now. ");
    speeches[0]?.play();
    expect(spoken.talkedOver()).toBeUndefined();
    claude.finish("The top post is about the launch.");
    expect(await spoken.done).toBe("The top post is about the launch.");
    expect(speeches[1]?.ended).toBe(true);
  });

  it("says all of Claude's words once the user is done, if they talked before any was heard", async () => {
    let userDone = () => {};
    const talking = new Promise<void>((resolve) => {
      userDone = resolve;
    });
    let talked = false;
    const { spoken, claude, speeches } = setup({ userDone: () => (talked ? talking : undefined) });
    claude.write("First the build. ");
    // The user talks over a filler, before any of Claude's words were heard.
    talked = true;
    expect(spoken.talkedOver()).toBeUndefined();
    expect(speeches[0]?.stopped).toBe(true);
    claude.write("Then the tests.");
    expect(speeches[1]?.text).toBe("");
    userDone();
    await vi.advanceTimersByTimeAsync(0);
    expect(speeches[1]?.text).toBe("First the build. Then the tests.");
    claude.finish("First the build. Then the tests.");
    expect(await spoken.done).toBe("First the build. Then the tests.");
    expect(speeches[1]?.ended).toBe(true);
  });

  it("says Claude's words once when the user talks over Varys while those words wait for them", async () => {
    const waits: Array<() => void> = [];
    const { spoken, claude, speeches } = setup({
      // The user is talking: Claude's words wait for them.
      userDone: () =>
        new Promise<void>((resolve) => {
          waits.push(resolve);
        }),
    });
    claude.write("First the build. ");
    // The user talks over a filler that is playing: none of Claude's words were heard yet.
    expect(spoken.talkedOver()).toBeUndefined();
    for (const resolve of waits) resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(speeches[1]?.text).toBe("First the build. ");
  });

  it("gives back the whole answer it was saying when talked over once Claude is done", async () => {
    const { spoken, claude } = setup({ startSpeech: () => fakeSpeech() });
    claude.finish("The build passed, and the tests too.");
    await vi.advanceTimersByTimeAsync(0);
    expect(spoken.talkedOver()).toBe("The build passed, and the tests too.");
  });

  it("says sorry if Claude fails before saying anything, and nothing more after", async () => {
    const before = setup();
    before.claude.fail(new Error("offline"));
    expect(await before.spoken.done).toBe("Sorry, something went wrong there.");
    expect(before.logs).toEqual(["Claude failed: offline"]);

    const after = setup();
    after.claude.write("Looking at it. ");
    after.claude.fail(new Error("offline"));
    expect(await after.spoken.done).toBe("Looking at it. ");
  });

  it("stops Claude and what it is saying", async () => {
    const { spoken, claude, speeches } = setup();
    claude.write("Let me ");
    spoken.stop();
    expect(claude.aborted()).toBe(true);
    expect(speeches[0]?.stopped).toBe(true);
    claude.finish("Let me check.");
    expect(await spoken.done).toBe("Let me ");
  });

  it("knows when what it said ends in a question", async () => {
    const { spoken, claude } = setup();
    claude.finish("Should I push it?");
    await spoken.done;
    expect(spoken.asks()).toBe(true);
  });
});
