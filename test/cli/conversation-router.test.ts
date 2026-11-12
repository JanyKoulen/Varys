import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../src/cli/agent-registry.js";
import {
  clockAnswer,
  createRouter,
  folderMatches,
  type Routed,
  type RouterParts,
  spokenStatus,
  statusReport,
  taskName,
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
      {
        id: "g",
        name: "game",
        state: "working",
        note: "fixing the jump",
        workingSince: 10 * hour - 120_000,
        lastActive: 0,
      },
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
    expect(says(await t.route("what's running?"))).toBe("game is working, 2 minutes in.");
    expect(says(await t.route("What local sessions do I have running right now?"))).toBe(
      "game is working, 2 minutes in.",
    );
    expect(says(await t.route("So... what's running?"))).toBe("game is working, 2 minutes in.");
    expect(says(await t.route("are you done yet?"))).toBe("game is working, 2 minutes in.");
    expect(t.started).toEqual([]);
  });

  it("leaves small talk and longer sentences to Claude, rather than reading out a status", async () => {
    const t = setup({
      sessions: () => [{ id: "g", name: "game", state: "working", lastActive: 0 }],
    });
    for (const words of [
      "how's it going?",
      "How is it going, bro",
      "what's going on",
      "what's happening",
      "I wonder what's running on the server",
      "what are you doing tonight",
    ]) {
      expect("answer" in (await t.route(words)), words).toBe(true);
    }
    expect(t.started).toHaveLength(6);
  });

  it("stops the task in progress only while one is", async () => {
    const t = setup();
    expect(await t.route("stop", true)).toEqual({ stop: true });
    expect(await t.route("okay, cancel that", true)).toEqual({ stop: true });
    expect(await t.route("Okay... stop.", true)).toEqual({ stop: true });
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

describe("spokenStatus", () => {
  const now = 10 * hour;
  const task = (id: string, extra: Partial<ShelfEntry> = {}): ShelfEntry => ({
    kind: "task",
    id,
    since: now - 120_000,
    at: now - 60_000,
    title: "Yeah, I was- try to learn",
    state: "working",
    ...extra,
  });

  it("says so when nothing is running", () => {
    expect(spokenStatus([], [], now)).toBe("Nothing is running.");
  });

  it("leaves out idle sessions and finished tasks", () => {
    const sessions: AgentStatus[] = [
      { id: "a", name: "Claude", state: "idle", note: "Done.", lastActive: 0 },
      { id: "b", name: "website", state: "waiting", note: "All green.", lastActive: 0 },
      { id: "c", name: "api", state: "ended", lastActive: 0 },
    ];
    const shelf = [
      task("task-1", { state: "done" }),
      task("task-2", { state: "failed" }),
      { ...task("w"), kind: "session" as const, state: "ended", title: "website" },
    ];
    expect(spokenStatus(sessions, shelf, now)).toBe("Nothing is running.");
  });

  it("calls a request Varys runs 'your request', not words from the transcript", () => {
    const home = "/Users/a/Varys General";
    const shelf = [
      task("task-1", { folder: home, note: "running commands" }),
      task("task-2", { folder: "/Users/a/code/website", since: now - 40_000 }),
      task("task-3", { folder: home, state: "approval", note: "asks to run npm test" }),
      task("task-4", { folder: "/Users/a/Varys" }),
    ];
    expect(spokenStatus([], shelf, now, home)).toBe(
      "Your request is still going, 2 minutes in, running commands. " +
        "Your request in website is still going, 40 seconds in. " +
        "Another request needs your approval. And 1 more.",
    );
    expect(spokenStatus([], [task("task-4", { folder: "/Users/a/Varys" })], now, home)).toBe(
      "Your request in your Varys project is still going, 2 minutes in.",
    );
  });

  it("calls a routine by its name", () => {
    const shelf = [task("morning-briefing-1", { title: "morning-briefing", note: "using Gmail" })];
    expect(spokenStatus([], shelf, now)).toBe(
      "The morning briefing routine is still going, 2 minutes in, using Gmail.",
    );
  });

  it("says which sessions work or need the user, telling two of one name apart", () => {
    const sessions: AgentStatus[] = [
      {
        id: "a",
        name: "game",
        topic: "fix the jump",
        state: "working",
        workingSince: now - 30_000,
        lastActive: 0,
      },
      { id: "b", name: "game", topic: "add a pause menu", state: "approval", lastActive: 0 },
      {
        id: "c",
        name: "Claude, look at the trace",
        topic: "look at the trace",
        state: "working",
        lastActive: 0,
      },
    ];
    expect(spokenStatus(sessions, [], now)).toBe(
      "game, fix the jump, is working, 30 seconds in. " +
        "game, add a pause menu, needs your approval. " +
        "Claude, look at the trace, is working.",
    );
  });

  it("leaves out a task that has said nothing for five hours", () => {
    expect(spokenStatus([], [task("task-1", { at: now - 6 * hour })], now)).toBe(
      "Nothing is running.",
    );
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

  describe("projects", () => {
    const site = { name: "personal-website", folder: "/Users/a/code/site" };
    const shop = { name: "shop", folder: "/Users/a/code/shop" };
    const projects = (words: string) =>
      [site, shop].filter((project) =>
        words.includes(project.name === "personal-website" ? "website" : project.name),
      );

    it("runs a request about a project in its folder, in a new session", async () => {
      const t = setup({ projects });
      await t.route("check the open PR on my website");
      expect(t.started).toEqual([
        { words: "check the open PR on my website", folder: site.folder, fresh: true },
      ]);
    });

    it("continues the project's session while the user keeps talking about it", async () => {
      let clock = 10 * hour;
      const t = setup({ projects, now: () => clock });
      await t.route("what does my website say about internships");
      clock += 60_000;
      await t.route("and make it shorter");
      clock += 60_000;
      await t.route("on the website, add a contact page");
      expect(t.started).toEqual([
        { words: "what does my website say about internships", folder: site.folder, fresh: true },
        { words: "and make it shorter", folder: site.folder, fresh: false },
        { words: "on the website, add a contact page", folder: site.folder, fresh: false },
      ]);
      // Anything that doesn't carry on the request goes to the general session.
      await t.route("what is the weather like?");
      expect(t.started.at(-1)).toEqual({ words: "what is the weather like?", fresh: false });
      await t.route("Very.");
      expect(t.started).toHaveLength(4);
      // Later, a request naming nothing is general again.
      clock += 11 * 60_000;
      await t.route("play some music");
      expect(t.started.at(-1)).toEqual({ words: "play some music", fresh: false });
    });

    it("keeps the last project in mind for the general chat, until the user leaves it", async () => {
      let clock = 10 * hour;
      const t = setup({ projects, now: () => clock });
      expect(t.router.recentProject()).toBeUndefined();
      await t.route("fix the signup wizard on my website");
      expect(t.router.recentProject()).toEqual({
        folder: site.folder,
        words: "fix the signup wizard on my website",
        at: clock,
      });
      await t.route("and make it blue");
      expect(t.router.recentProject()?.words).toBe("and make it blue");
      // Something else goes to the general chat, which still knows where the user was.
      await t.route("what does the error on the second step mean");
      expect(t.started.at(-1)?.folder).toBeUndefined();
      expect(t.router.recentProject()?.folder).toBe(site.folder);
      await t.route("back to the general chat, what's on today");
      expect(t.router.recentProject()).toBeUndefined();
      await t.route("on the website, add a footer");
      clock += 31 * 60_000;
      expect(t.router.recentProject()).toBeUndefined();
    });

    it("asks which project when the words name two, and runs it where the user says", async () => {
      const t = setup({ projects });
      expect(says(await t.route("compare the website and the shop"))).toBe(
        "Your personal-website or shop?",
      );
      await t.route("the shop");
      expect(t.started).toEqual([
        { words: "compare the website and the shop", folder: shop.folder, fresh: true },
      ]);
    });

    it("leaves 'my chat in the website' to Claude, which knows the user's chats", async () => {
      const t = setup({ projects });
      await t.route("send that to my chat in the website");
      expect(t.started).toEqual([{ words: "send that to my chat in the website", fresh: false }]);
    });

    it("follows a project Claude handed a request to", async () => {
      const t = setup({ projects });
      t.router.follow(site.folder);
      await t.route("and push it");
      expect(t.started).toEqual([{ words: "and push it", folder: site.folder, fresh: false }]);
    });

    describe("with chats the user can see", () => {
      /** Where words went into a chat there, as the project's agent would show it. */
      const chats = () => {
        const sent: Array<{ folder: string; words: string; fresh: boolean; title: string }> = [];
        const toProject: RouterParts["toProject"] = async (folder, words, options) => {
          sent.push({ folder, words, ...options });
          return "Okay, I started a chat for it.";
        };
        return { sent, toProject };
      };

      it("puts a request naming a project straight into a chat there, without a run here", async () => {
        const c = chats();
        const t = setup({ projects, toProject: c.toProject });
        const routed = await t.route("Varys, how many commits are on my website?");
        expect(says(routed)).toBe("Okay, I started a chat for it.");
        expect(c.sent).toEqual([
          {
            folder: site.folder,
            words: "Varys, how many commits are on my website?",
            fresh: false,
            title: "how many commits are on my website",
          },
        ]);
        expect(t.started).toEqual([]);
        // Words that carry it on go there too.
        await t.route("and make it a list");
        expect(c.sent.map((each) => each.words)).toContain("and make it a list");
        expect(t.started).toEqual([]);
      });

      it("starts a new chat when the user asks for a new task there", async () => {
        const c = chats();
        const t = setup({ toProject: c.toProject });
        await t.route("start a task in the game add a pause menu");
        expect(c.sent).toEqual([
          {
            folder: "/Users/a/code/my-game",
            words: "add a pause menu",
            fresh: true,
            title: "add a pause menu",
          },
        ]);
      });

      it("runs it as Varys's own task there when the project has no such chat", async () => {
        const t = setup({ projects, toProject: async () => undefined });
        expect("answer" in (await t.route("check the open PR on my website"))).toBe(true);
        expect(t.started).toEqual([
          { words: "check the open PR on my website", folder: site.folder, fresh: true },
        ]);
      });

      it("sends the user's answer back to the chat that just asked them something", async () => {
        let clock = 10 * hour;
        const c = chats();
        let answered = { folder: site.folder, at: clock, question: true };
        const t = setup({
          projects,
          toProject: c.toProject,
          answered: () => answered,
          now: () => clock,
        });
        clock += 20_000;
        await t.route("yes, deploy it");
        expect(c.sent.map((each) => each.words)).toEqual(["yes, deploy it"]);
        expect(t.started).toEqual([]);

        // Not when it asked nothing, or a while ago, or the user goes back to the general chat.
        answered = { folder: site.folder, at: clock, question: false };
        await t.route("what's the weather tomorrow");
        answered = { folder: site.folder, at: clock - 5 * 60_000, question: true };
        await t.route("play some music");
        answered = { folder: site.folder, at: clock, question: true };
        await t.route("back to the general chat, what's on today");
        expect(c.sent).toHaveLength(1);
        expect(t.started.map((each) => each.folder)).toEqual([undefined, undefined, undefined]);
      });
    });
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

describe("clockAnswer", () => {
  // Monday 9 November 2026, 14:05 UTC.
  const at = new Date(Date.UTC(2026, 10, 9, 14, 5));

  it("tells the time and the date from the clock", () => {
    for (const words of [
      "what time is it",
      "What time is it?",
      "Um, what time is it now?",
      "what's the time",
      "tell me the time please",
      "do you know the time",
      "Varys, what time is it",
    ]) {
      expect(clockAnswer(words, at, "UTC")).toBe("It's 2:05 PM.");
    }
    for (const words of [
      "what's the date",
      "what's today's date?",
      "what day is it today",
      "What day of the week is it?",
      "what is today",
    ]) {
      expect(clockAnswer(words, at, "UTC")).toBe("It's Monday, November 9.");
    }
    expect(clockAnswer("what time is it", at, "Europe/Amsterdam")).toBe("It's 3:05 PM.");
  });

  it("leaves anything more to Claude", () => {
    for (const words of [
      "what time is it in Tokyo",
      "what time is my meeting",
      "what time does the store close",
      "what's the date of the concert",
      "what day is the dentist",
      "remind me what time it is in an hour",
    ]) {
      expect(clockAnswer(words, at, "UTC")).toBeUndefined();
    }
  });

  it("is answered by the router without Claude", async () => {
    const t = setup({ now: () => Date.UTC(2026, 10, 9, 14, 5) });
    expect(says(await t.route("Okay, what time is it?"))).toMatch(/^It's \d{1,2}:05 [AP]M\.$/);
    expect(says(await t.route("can you tell me the time"))).toMatch(/^It's \d{1,2}:05 [AP]M\.$/);
    expect(t.started).toEqual([]);
  });
});
