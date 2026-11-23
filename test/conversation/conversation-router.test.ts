import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../../src/chats/agent-registry.js";
import {
  createRouter,
  folderMatches,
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
  /** What Claude answers each request with. */
  let reply = "answer";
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
    folders: () => ["/Users/a/code/my-game", "/Users/a/code/varys"],
    task: (words, options) => {
      started.push({
        words,
        ...(options.folder === undefined ? {} : { folder: options.folder }),
        fresh: options.fresh,
      });
      return async () => reply;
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
  const answerWith = (text: string) => {
    reply = text;
  };
  return { router, route, started, told, fired, answerWith };
}

const says = (routed: Routed) => ("say" in routed ? routed.say : undefined);
/** Claude works on the request and answers it. */
const answered = async (routed: Routed) => {
  if ("answer" in routed) await routed.answer(() => {}, new AbortController().signal);
};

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

  it("asks for the task when the user names only the project", async () => {
    for (const said of [
      "start a new session in the game",
      "open a new chat in my-game",
      "start a task in the game and",
    ]) {
      const t = setup();
      expect(says(await t.route(said))).toBe("What should the task be?");
      expect(t.started).toEqual([]);
    }
  });

  it("starts the task the user names when asked for it", async () => {
    const t = setup();
    expect(says(await t.route("start a new session in the game"))).toBe("What should the task be?");
    expect("answer" in (await t.route("add a pause menu"))).toBe(true);
    expect(t.started).toEqual([
      { words: "add a pause menu", folder: "/Users/a/code/my-game", fresh: true },
    ]);
    // "Never mind" doesn't become a task.
    const other = setup();
    await other.route("start a task in the game");
    await other.route("never mind");
    expect(other.started.some((task) => task.folder !== undefined)).toBe(false);
  });

  it("asks which folder once the task is said, when two fit", async () => {
    const t = setup({ folders: () => ["/Users/a/code/game", "/Users/a/old/game"] });
    expect(says(await t.route("start a task in the game"))).toBe("What should the task be?");
    expect(says(await t.route("fix the jump"))).toBe(
      "There are 2: game in code, or game in old. Which one?",
    );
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
      open("touch", { name: "your Topic One chat", title: "Topic One", state: "idle", lastActive: 9 }),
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

    it("takes the project's name as the answer, though its folder is called something else", async () => {
      const t = setup({ projects });
      expect(says(await t.route("copy the website's prices to the shop"))).toBe(
        "Your personal-website or shop?",
      );
      await t.route("the personal website");
      expect(t.started).toEqual([
        { words: "copy the website's prices to the shop", folder: site.folder, fresh: true },
      ]);
    });

    it("starts a new task in a project no session ran in today", async () => {
      const t = setup({ projects, folders: () => [] });
      expect(says(await t.route("start a new task in the shop to update the prices"))).toBe(
        undefined,
      );
      expect(says(await t.route("start a task in the shop"))).toBe("What should the task be?");
      expect(t.started).toEqual([{ words: "update the prices", folder: shop.folder, fresh: true }]);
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

      it("puts a request naming two projects into the picked one's open chat, not a new one", async () => {
        const c = chats();
        const t = setup({ projects, toProject: c.toProject });
        expect(says(await t.route("copy the website's prices to the shop"))).toBe(
          "Your personal-website or shop?",
        );
        await t.route("the shop");
        expect(c.sent).toEqual([
          {
            folder: shop.folder,
            words: "copy the website's prices to the shop",
            fresh: false,
            title: "copy the website's prices to the shop",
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

      it("stops carrying words on to a project once the user talks to the general chat", async () => {
        let clock = 10 * hour;
        const c = chats();
        const t = setup({ projects, toProject: c.toProject, now: () => clock });
        // Claude handed a PR check on to the website: "and…" carries it on there.
        t.router.follow(site.folder, "check the latest PR");
        await t.route("and make it shorter");
        expect(c.sent.map((each) => each.words)).toEqual(["and make it shorter"]);
        // Then something else: "send it" no longer means the PR.
        clock += 30_000;
        await t.route("take this picture");
        clock += 30_000;
        await t.route("send it to Contact One");
        expect(c.sent).toHaveLength(1);
        expect(t.started).toEqual([
          { words: "take this picture", fresh: false },
          { words: "send it to Contact One", fresh: false },
        ]);
        // The general chat still knows where the user was.
        expect(t.router.recentProject()?.folder).toBe(site.folder);
      });

      it("sends the answer to what the general chat asked back to it, over a project's question said before", async () => {
        let clock = 10 * hour;
        const c = chats();
        let last: { folder: string; at: number; question: boolean } | undefined;
        const t = setup({
          projects,
          toProject: c.toProject,
          answered: () => last,
          now: () => clock,
        });
        t.router.follow(site.folder, "check the latest PR");
        await answered(await t.route("take this picture"));
        clock += 10_000;
        const asking = await t.route("send the picture to my sister");
        // The PR chat's finish starts to be said while Claude works on it.
        clock += 1000;
        const prAt = clock;
        clock += 2000;
        t.answerWith("Which sister, Contact One or Contact Two?");
        await answered(asking);
        clock += 8000;
        last = { folder: site.folder, at: prAt, question: true };
        await t.route("Send it to Contact One");
        expect(c.sent).toEqual([]);
        expect(t.started.at(-1)).toEqual({ words: "Send it to Contact One", fresh: false });
      });

      it("sends the answer to a project's question said after the general chat's answer there", async () => {
        let clock = 10 * hour;
        const c = chats();
        let last: { folder: string; at: number; question: boolean } | undefined;
        const t = setup({
          projects,
          toProject: c.toProject,
          answered: () => last,
          now: () => clock,
        });
        t.answerWith("Which sister, Contact One or Contact Two?");
        await answered(await t.route("send the picture to my sister"));
        clock += 5000;
        t.answerWith("Sent it to Contact One.");
        await answered(await t.route("Contact One"));
        expect(t.started.map((each) => each.words)).toEqual([
          "send the picture to my sister",
          "Contact One",
        ]);
        // Then the PR chat asks, and the user answers it.
        clock += 5000;
        last = { folder: site.folder, at: clock, question: true };
        clock += 5000;
        await t.route("yes, merge it");
        expect(c.sent.map((each) => each.words)).toEqual(["yes, merge it"]);
      });

      it("keeps the general chat's question over carrying on a project it handed words to", async () => {
        let clock = 10 * hour;
        const c = chats();
        const t = setup({ projects, toProject: c.toProject, now: () => clock });
        const routed = await t.route("check the latest PR");
        // Claude hands it on, and asks something of its own.
        t.router.follow(site.folder, "check the latest PR");
        t.answerWith("I passed it to your website chat. Should I send the photo to Contact One too?");
        await answered(routed);
        clock += 5000;
        await t.route("yes, send it");
        expect(c.sent).toEqual([]);
        expect(t.started.at(-1)).toEqual({ words: "yes, send it", fresh: false });
        // Once that is answered, "and…" is about the general chat's work too.
        t.answerWith("Sent.");
        clock += 5000;
        await t.route("and push it");
        expect(c.sent).toEqual([]);
      });

      it('takes words that went to a project\'s chat back to the general chat on "no, that was for you"', async () => {
        let clock = 10 * hour;
        const c = chats();
        const withdrawn: string[] = [];
        // The website's chat asked something; "send it to Contact One" goes back there.
        const t = setup({
          projects,
          toProject: c.toProject,
          answered: () => ({ folder: site.folder, at: clock - 10_000, question: true }),
          withdraw: (folder) => withdrawn.push(folder),
          now: () => clock,
        });
        await t.route("send it to Contact One");
        expect(c.sent.map((each) => each.words)).toEqual(["send it to Contact One"]);
        clock += 5000;
        const routed = await t.route("No, that was for you.");
        expect("answer" in routed).toBe(true);
        expect(t.started).toEqual([{ words: "send it to Contact One", fresh: false }]);
        expect(withdrawn).toEqual([site.folder]);
        // Only once, and the website no longer counts as where the user was.
        expect(t.router.recentProject()).toBeUndefined();
        await t.route("No, that was for you.");
        expect(withdrawn).toHaveLength(1);
      });

      it('leaves "wrong chat" to the general chat when nothing just went to a project', async () => {
        let clock = 10 * hour;
        const c = chats();
        const withdrawn: string[] = [];
        const t = setup({
          projects,
          toProject: c.toProject,
          withdraw: (folder) => withdrawn.push(folder),
          now: () => clock,
        });
        await t.route("check the open PR on my website");
        // Long after, or after something else went to the general chat.
        clock += 3 * 60_000;
        await t.route("wrong chat");
        await t.route("check the open PR on my website");
        await t.route("what's the weather");
        await t.route("wrong chat");
        expect(withdrawn).toEqual([]);
        expect(t.started.map((each) => each.words)).toEqual([
          "wrong chat",
          "what's the weather",
          "wrong chat",
        ]);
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
