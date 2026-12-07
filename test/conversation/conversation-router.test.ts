import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../src/chats/agent-registry.js";
import {
  createRouter,
  type Routed,
  type RouterParts,
  sessionsNote,
  statusReport,
  taskName,
} from "../../src/conversation/conversation-router.js";
import type { ShelfEntry } from "../../src/memory/shelf.js";

const hour = 3_600_000;

function setup(overrides: Partial<RouterParts> = {}) {
  const started: Array<{ words: string; folder?: string; fresh: boolean }> = [];
  const told: string[] = [];
  /** The session the user talks with directly, if any. */
  let talking: string | undefined;
  const fired: string[] = [];
  const router = createRouter({
    use: async (words) =>
      /use the phone camera/.test(words) ? "Okay, the phone camera." : undefined,
    switchboard: {
      direct: async (words) => {
        if (talking === undefined) return undefined;
        told.push(words);
        return "";
      },
    },
    task: (words, options) => {
      started.push({
        words,
        ...(options.folder === undefined ? {} : { folder: options.folder }),
        fresh: options.fresh,
      });
      return async () => "answer";
    },
    routine: (words) => {
      if (!/good night/.test(words)) return false;
      fired.push(words);
      return true;
    },
    ...overrides,
  });
  const route = (words: string, working = false) => router.route(words, { working });
  const talkWith = (name: string | undefined) => {
    talking = name;
  };
  return { router, route, started, told, fired, talkWith };
}

const says = (routed: Routed) => ("say" in routed ? routed.say : undefined);
describe("conversation router", () => {
  it("gives a new request to the conversation's own task, word for word", async () => {
    const t = setup();
    const routed = await t.route("Okay, can you write an email to my sister");
    expect("answer" in routed).toBe(true);
    expect(t.started).toEqual([
      { words: "Okay, can you write an email to my sister", fresh: false },
    ]);
  });

  it("leaves sessions, projects and folders to Claude, however the words name them", async () => {
    const t = setup();
    const words = [
      "tell the game the jump feels floaty",
      "start a task in the game: add a pause menu",
      "let me talk to the website chat",
      "No, that was for you.",
      "and make it shorter",
    ];
    for (const said of words) {
      expect("answer" in (await t.route(said)), said).toBe(true);
    }
    expect(t.started.map((each) => each.words)).toEqual(words);
    expect(t.told).toEqual([]);
  });

  it("passes words straight to the session the user talks with directly", async () => {
    const t = setup();
    t.talkWith("game");
    expect(says(await t.route("the jump feels floaty"))).toBe("");
    expect(t.told).toEqual(["the jump feels floaty"]);
    expect(t.started).toEqual([]);
    // "Stop" still stops Claude's work at once, and devices still switch.
    expect(await t.route("stop", true)).toEqual({ stop: true });
    expect(says(await t.route("use the phone camera"))).toBe("Okay, the phone camera.");
  });

  it("leaves the time, what's running and small talk to Claude, which answers all but stop", async () => {
    const t = setup();
    const words = [
      "what's running?",
      "are you done yet?",
      "what time is it?",
      "what's the date?",
      "how's it going?",
      "I wonder what's running on the server",
    ];
    for (const said of words) {
      expect("answer" in (await t.route(said)), said).toBe(true);
    }
    expect(t.started).toHaveLength(words.length);
  });

  it("stops the task in progress only while one is, and only for a stop", async () => {
    const t = setup();
    for (const words of [
      "stop",
      "okay, cancel that",
      "Okay... stop.",
      "never mind",
      "Forget it, Varys.",
      "No, that's the wrong one. Stop.",
    ]) {
      expect(await t.route(words, true), words).toEqual({ stop: true });
    }
    // Nothing of Varys's is running: maybe the music, which is Claude's to stop.
    expect("answer" in (await t.route("stop", false))).toBe(true);
    expect("answer" in (await t.route("stop the music", true))).toBe(true);
    // "Hold on" only stops what Varys is saying: the work goes on.
    expect("answer" in (await t.route("hold on", true))).toBe(true);
  });

  it("answers its name said alone with 'Yes?', misheard as a real word too", async () => {
    const t = setup();
    for (const words of ["Varys?", "Hey Veris.", "Very.", "Ferris?"]) {
      expect(says(await t.route(words)), words).toBe("Yes?");
    }
    expect("answer" in (await t.route("I loved Paris"))).toBe(true);
    expect(t.started).toHaveLength(1);
  });

  it("switches devices and runs phrase routines without Claude", async () => {
    const t = setup();
    expect(says(await t.route("use the phone camera"))).toBe("Okay, the phone camera.");
    expect(says(await t.route("good night"))).toBe("");
    expect(t.fired).toEqual(["good night"]);
    expect(t.started).toEqual([]);
  });
});

describe("statusReport", () => {
  it("says when nothing is going on", () => {
    expect(statusReport([], [], 0)).toBe(
      "Nothing is running, and nothing happened in the last five hours.",
    );
  });

  it("leaves out what is older than five hours", () => {
    const shelf: ShelfEntry[] = [
      { kind: "task", id: "old", since: 0, at: 0, title: "old task", state: "done" },
      { kind: "session", id: "w", since: 5 * hour, at: 5 * hour, title: "website", state: "ended" },
    ];
    expect(statusReport([], shelf, 6 * hour)).toBe("website ended earlier.");
  });

  it("says how long a task has run and what it is doing", () => {
    const shelf: ShelfEntry[] = [
      {
        kind: "task",
        id: "x",
        since: 0,
        at: 30_000,
        title: "open X",
        state: "working",
        note: "using the browser",
      },
    ];
    expect(statusReport([], shelf, 40_000)).toBe(
      'The task "open X" is working, 40 seconds in, using the browser.',
    );
  });
});

describe("sessionsNote", () => {
  const open = (id: string, extra: Partial<AgentStatus> = {}): AgentStatus => ({
    id,
    name: "your Varys chat",
    folder: "/me/Varys",
    lastActive: 0,
    ...extra,
  });

  it("puts the chats that matter first and counts the ones only open", () => {
    const sessions: AgentStatus[] = [
      ...Array.from({ length: 30 }, (_, index) => open(`quiet-${index}`)),
      open("old", { state: "idle", note: "Messages is open to Contact One.", lastActive: 1 }),
      open("touch", {
        name: "your Topic One chat",
        title: "Topic One",
        state: "idle",
        lastActive: 9,
      }),
      open("site", { name: "Personel Website", folder: "/me/site", lastActive: 5 }),
      open("pr", { state: "working", topic: "check the latest PR", note: "Check the latest PR." }),
      open("ask", { name: "game", folder: "/code/game", state: "approval", note: "Run tests?" }),
    ];
    expect(sessionsNote(sessions)).toBe(
      [
        "game needs your approval: Run tests?",
        'Your Varys chat ("check the latest PR") is working.',
        "Your Topic One chat is idle.",
        "Personel Website is open.",
        "Your Varys chat is idle: Messages is open to Contact One.",
        "30 other chats are open with nothing going on.",
      ].join(" "),
    );
  });

  it("tells chats that would read the same apart, or counts them", () => {
    expect(
      sessionsNote([
        open("a", { state: "idle", topic: "fix the zap sound", lastActive: 2 }),
        open("b", { state: "idle", topic: "check the latest PR", lastActive: 1 }),
        open("c", { name: "game", folder: "/code/game", state: "idle" }),
        open("d", { name: "game", folder: "/code/game", state: "idle" }),
      ]),
    ).toBe(
      'Your Varys chat ("fix the zap sound") is idle. Your Varys chat ("check the latest PR") is idle. game is idle. One other chat is open with nothing going on.',
    );
    expect(sessionsNote([open("a"), open("b")])).toBe("2 chats are open with nothing going on.");
    expect(sessionsNote([])).toBe("");
  });
});

describe("taskName", () => {
  it("names a task in a few words from the request", () => {
    expect(taskName("Okay, can you write an email to my sister about Sunday please")).toBe(
      "write an email to my sister",
    );
    expect(taskName("open X for me.")).toBe("open X");
    expect(taskName("I want you to check the open PR on my website")).toBe(
      "check the open PR on my website",
    );
    expect(taskName("play some music")).toBe("play some music");
    expect(taskName("Please...")).toBe("Please...");
  });

  it("titles a task by its short name", async () => {
    const titles: string[] = [];
    const t = setup({
      task: (_words, options) => {
        titles.push(options.title);
        return async () => "";
      },
    });
    await t.route("Hey Varys, could you book a table for two at the Thai place tonight");
    expect(titles).toEqual(["book a table for two"]);
  });
});
