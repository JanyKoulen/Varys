import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../src/cli/agent-registry.js";
import {
  createRouter,
  folderMatches,
  type Routed,
  type RouterParts,
  statusReport,
} from "../../src/cli/conversation-router.js";
import type { ShelfEntry } from "../../src/routines/shelf.js";

const hour = 3_600_000;

function setup(overrides: Partial<RouterParts> = {}) {
  const started: Array<{ words: string; folder?: string; fresh: boolean }> = [];
  const told: string[] = [];
  const fired: string[] = [];
  const router = createRouter({
    use: async (words) =>
      /use the phone camera/.test(words) ? "Okay, the phone camera." : undefined,
    switchboard: {
      route: async (words) => {
        if (!/^tell the game/.test(words)) return undefined;
        told.push(words);
        return "Okay, told game.";
      },
    },
    sessions: () => [],
    shelf: () => [],
    folders: () => ["/Users/a/code/my-game", "/Users/a/code/varys"],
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
    now: () => 10 * hour,
    ...overrides,
  });
  const route = (words: string, working = false) => router.route(words, { working });
  return { router, route, started, told, fired };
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

  it("passes words for an open session to the switchboard, and Varys's reply back", async () => {
    const t = setup();
    expect(says(await t.route("tell the game the jump feels floaty"))).toBe("Okay, told game.");
    expect(t.told).toEqual(["tell the game the jump feels floaty"]);
    expect(t.started).toEqual([]);
  });

  it("starts a new task in the project folder the user names", async () => {
    const t = setup();
    expect("answer" in (await t.route("start a task in the game add a pause menu"))).toBe(true);
    expect(t.started).toEqual([
      { words: "add a pause menu", folder: "/Users/a/code/my-game", fresh: true },
    ]);
    // What the user says next goes into that task, until the conversation ends.
    await t.route("and make it pause the music too");
    expect(t.started[1]).toEqual({
      words: "and make it pause the music too",
      folder: "/Users/a/code/my-game",
      fresh: false,
    });
    t.router.conversationEnded();
    await t.route("what's the weather");
    expect(t.started[2]).toEqual({ words: "what's the weather", fresh: false });
  });

  it("asks which folder when two fit, and never guesses", async () => {
    const t = setup({ folders: () => ["/Users/a/code/game", "/Users/a/old/game"] });
    expect(says(await t.route("start a task in the game: fix the jump"))).toBe(
      "There are 2: game in code, or game in old. Which one?",
    );
    expect(t.started).toEqual([]);
    await t.route("the one in old");
    expect(t.started).toEqual([
      { words: "fix the jump", folder: "/Users/a/old/game", fresh: true },
    ]);
  });

  it("says so when no project has that name", async () => {
    const t = setup();
    expect(says(await t.route("start a task in the website to fix the header"))).toBe(
      "I don't know a project called website.",
    );
  });

  it("answers 'what's running?' from the sessions and shelf, without Claude", async () => {
    const sessions: AgentStatus[] = [
      { id: "g", name: "game", state: "working", note: "fixing the jump", lastActive: 0 },
    ];
    const shelf: ShelfEntry[] = [
      {
        kind: "task",
        id: "t1",
        since: 9 * hour,
        at: 9 * hour,
        title: "email my sister",
        state: "done",
      },
    ];
    const t = setup({ sessions: () => sessions, shelf: () => shelf });
    expect(says(await t.route("what's running?"))).toBe(
      'game is working: fixing the jump. The task "email my sister" is done.',
    );
    expect(t.started).toEqual([]);
  });

  it("stops the task in progress only while one is", async () => {
    const t = setup();
    expect(await t.route("stop", true)).toEqual({ stop: true });
    expect(await t.route("okay, cancel that", true)).toEqual({ stop: true });
    // Nothing of Varys's is running: maybe the music, which is Claude's to stop.
    expect("answer" in (await t.route("stop", false))).toBe(true);
    expect("answer" in (await t.route("stop the music", true))).toBe(true);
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
});

describe("folderMatches", () => {
  it("matches a folder by the words of its name", () => {
    expect(folderMatches("the game", "/code/my-game")).toBe(true);
    expect(folderMatches("my game", "/code/my-game")).toBe(true);
    expect(folderMatches("varys", "/code/Varys")).toBe(true);
    expect(folderMatches("game", "/code/website")).toBe(false);
    expect(folderMatches("the", "/code/the-game")).toBe(false);
  });
});
