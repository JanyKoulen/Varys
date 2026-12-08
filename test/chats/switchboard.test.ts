import { describe, expect, it, vi } from "vitest";
import type { InboxResult } from "../../src/agents/session-inbox.js";
import { createAgentRegistry } from "../../src/chats/agent-registry.js";
import type { JudgedLine } from "../../src/chats/moment-judge.js";
import {
  createSwitchboard,
  type SwitchboardParts,
  whoTalked,
} from "../../src/chats/switchboard.js";
import {
  bundle,
  doneLine,
  headline,
  spokenName,
  statusLine,
} from "../../src/chats/switchboard-words.js";

function setup(
  reply: (socket: string) => InboxResult = () => ({ sent: true }),
  extra: Partial<SwitchboardParts> = {},
) {
  let clock = 0;
  const agents = createAgentRegistry({ now: () => clock });
  agents.update({
    sessionId: "web",
    folder: "/code/web",
    state: "idle",
    harness: "claude-code",
    socket: "/sock/web",
  });
  agents.rename("web", "tester");
  agents.update({ sessionId: "old", folder: "/code/old", state: "idle", harness: "gemini-cli" });
  const spoken: string[] = [];
  const sent: { socket: string; text: string }[] = [];
  const switchboard = createSwitchboard({
    agents,
    send: async (socket, text) => {
      sent.push({ socket, text });
      return reply(socket);
    },
    speak: async (text) => {
      spoken.push(text);
    },
    busy: () => false,
    log: () => {},
    now: () => clock,
    ...extra,
  });
  const tick = (ms: number) => {
    clock += ms;
  };
  return { agents, switchboard, spoken, sent, tick };
}

/** The user's words inside a message written to an inbox. */
const words = (text: string | undefined) => /"(.*)"/.exec(text ?? "")?.[1];

describe("switchboard", () => {
  it("writes the user's words to the session's inbox", async () => {
    const { switchboard, sent } = setup();
    expect(await switchboard.tell("main is green", "tester")).toBe(
      "Told tester in web; its answer is said when it comes.",
    );
    expect(sent.map((message) => message.socket)).toEqual(["/sock/web"]);
    expect(words(sent[0]?.text)).toBe("main is green.");
    expect(sent[0]?.text).toContain("The user said this to you out loud, through Varys");
    // A Claude Code session is told how its auto mode treats a message.
    expect(sent[0]?.text).toContain("auto mode");
  });

  it("tells a session when the words were passed on by a run, not said by the user", async () => {
    const { switchboard, sent } = setup();
    await switchboard.tell("push to main", "tester", false, "One of Varys's own runs");
    expect(sent[0]?.text).toContain(
      "One of Varys's own runs passed this on to you through Varys; the user didn't say it",
    );
    expect(sent[0]?.text).not.toContain("said this to you out loud");
  });

  it("tells a session only what its own agent's rules need", async () => {
    const { agents, switchboard, sent } = setup();
    agents.update({
      sessionId: "thread",
      folder: "/code/api",
      state: "idle",
      harness: "codex",
      socket: "thread",
    });
    await switchboard.tell("add a test", "api");
    expect(sent[0]?.text).toContain("The user said this to you out loud, through Varys");
    expect(sent[0]?.text).not.toMatch(/auto mode|Claude Code/);
  });

  it("says when the session named can't take messages", async () => {
    const { switchboard, sent } = setup();
    expect(await switchboard.tell("stop", "old")).toContain(
      "Gemini CLI session, and those can't take messages yet",
    );
    expect(await switchboard.tell("hi", "old", true)).toContain("can't take messages");
    expect(switchboard.focus()).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("says a session whose inbox is gone isn't open any more", async () => {
    const { switchboard } = setup(() => ({ sent: false, reason: "gone" }));
    expect(await switchboard.tell("rerun it", "tester")).toBe("tester in web isn't open any more.");
  });

  it("says the session's answer to what the user told it, and nothing else", async () => {
    const { agents, switchboard, spoken, tick } = setup();
    const tester = agents.match("tester")[0];
    if (tester === undefined) throw new Error("no tester");
    // A turn the user didn't ask for isn't read out.
    expect(await switchboard.finished(tester, "Refactored the parser.")).toBe(false);

    await switchboard.tell("run the suite", "tester");
    tick(5000);
    expect(await switchboard.finished(tester, "All 120 tests pass.")).toBe(true);
    expect(spoken).toEqual(["tester in web says: All 120 tests pass."]);
    spoken.length = 0;
    // Only once.
    expect(await switchboard.finished(tester, "Something else.")).toBe(false);

    // A long answer: only its headline, never the whole reply with its paths.
    await switchboard.tell("I approve", "tester");
    tick(5000);
    const reply =
      "Your approval reached me through another session, and I can't take that as permission. I wrote the message to /Users/me/.claude/jobs/90127238/tmp/msg.txt so you can send it. Messages is open with the text typed in. Open this chat and approve it there?";
    expect(await switchboard.finished(tester, reply)).toBe(true);
    expect(spoken).toEqual([
      "tester in web says: Your approval reached me through another session, and I can't take that as permission. Open this chat and approve it there?",
    ]);
    expect(switchboard.lastAnswer()).toMatchObject({ question: true });

    // An answer that comes much later isn't read out of the blue.
    await switchboard.tell("run it again", "tester");
    tick(60 * 60_000);
    expect(await switchboard.finished(tester, "Passed again.")).toBe(false);
  });

  it("doesn't read out the reply of a session that already told the user itself", async () => {
    const { agents, switchboard, spoken, tick } = setup();
    const tester = agents.match("tester")[0];
    if (tester === undefined) throw new Error("no tester");
    await switchboard.tell("is the build green?", "tester");
    tick(3000);
    // It answers out loud with say, in its own words, and then ends its turn.
    expect(await switchboard.deliver(tester, "Yes, it's green.", "reply")).toBe("said");
    tick(2000);
    expect(await switchboard.finished(tester, "Yes, the build is green. Details below.")).toBe(
      false,
    );
    expect(spoken).toEqual(["tester in web says: Yes, it's green."]);
    // Progress alone isn't its answer: the reply is still read out.
    spoken.length = 0;
    await switchboard.tell("run the suite", "tester");
    tick(1000);
    await switchboard.deliver(tester, "Running the suite now.", "update");
    tick(2000);
    expect(await switchboard.finished(tester, "All 120 tests pass.")).toBe(true);
    expect(spoken).toContain("tester in web says: All 120 tests pass.");
  });

  it("says whether an agent's line was said, or when it will be", async () => {
    const { switchboard } = setup();
    const tester = { id: "web", name: "tester" };
    expect(await switchboard.deliver(tester, "The build is green.", "reply")).toBe("said");
    expect(await switchboard.deliver(tester, "Tests are running.", "update")).toBe("pause");
    expect(await switchboard.deliver(tester, "Coverage went up.", "fyi")).toBe("asked");
    switchboard.presence(false);
    expect(await switchboard.deliver(tester, "Need your OK.", "reply")).toBe("away");
    switchboard.stop();
  });

  it("answers at once when a reply waits for the user to be free, and says it once they are", async () => {
    // Waiting on the user could outlast the agent's call, which then failed and was tried again.
    let busy = true;
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents: createAgentRegistry(),
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => busy,
      log: () => {},
      retryMs: 1,
    });
    const tester = { id: "web", name: "tester" };
    expect(await switchboard.deliver(tester, "The build is green.", "reply")).toBe("busy");
    expect(spoken).toEqual([]);
    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["tester says: The build is green."]);
  });

  it("says the outcome of a long turn the user started at the session's screen", async () => {
    let clock = 0;
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      log: () => {},
      bundleMs: 1,
      now: () => clock,
    });
    const report = (state: "working" | "waiting") =>
      agents.update({ sessionId: "site", folder: "/code/website", state, harness: "claude-code" });

    // A quick turn: the user is still at its screen.
    report("working");
    clock += 20_000;
    expect(await switchboard.finished(report("waiting") as never, "Fixed the typo.")).toBe(false);

    report("working");
    clock += 5 * 60_000;
    const done = report("waiting");
    if (done === undefined) throw new Error("no session");
    expect(
      await switchboard.finished(
        done,
        "The new design is in. It builds cleanly. Should I deploy it?",
      ),
    ).toBe(true);
    // Said at the next pause, after other updates have had a moment to join it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["website says: I'm done. The new design is in. Should I deploy it?"]);

    // It already told the user itself during the turn: not said twice.
    report("working");
    clock += 2 * 60_000;
    await switchboard.deliver(done, "Deployed.", "reply");
    clock += 60_000;
    expect(await switchboard.finished(report("waiting") as never, "Deployed.")).toBe(false);

    // Progress it gave along the way isn't its outcome, which is still said at the end.
    spoken.length = 0;
    report("working");
    clock += 60_000;
    await switchboard.deliver(done, "Found the bug, fixing it now.", "update");
    await switchboard.deliver(done, "Tests are running.", "fyi");
    await new Promise((resolve) => setTimeout(resolve, 20));
    clock += 2 * 60_000;
    expect(
      await switchboard.finished(report("waiting") as never, "The bug is fixed and tests pass."),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([
      "website says: Found the bug, fixing it now.",
      "website says: I'm done. The bug is fixed and tests pass.",
    ]);
  });

  it("hands a turn the user didn't see end back to its session, once, to tell them itself", async () => {
    let clock = 0;
    let screen: { sees: boolean; why: string } | undefined = {
      sees: false,
      why: "its window isn't in front",
    };
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const logged: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      sees: async () => screen,
      log: (line) => logged.push(line),
      bundleMs: 1,
      now: () => clock,
    });
    const report = (state: "working" | "waiting") => {
      const agent = agents.update({
        sessionId: "s",
        folder: "/code/website",
        state,
        harness: "claude-code",
        socket: "/sock/s",
      });
      if (agent === undefined) throw new Error("no session");
      return agent;
    };

    // The turn ends behind another window: it goes back to the session, with a note.
    report("working");
    clock += 10_000;
    const note = await switchboard.handBack(report("waiting"));
    expect(note).toContain("the user didn't see this turn end");
    expect(note).toContain("say tool");
    expect(note).toContain("end your turn without saying anything more");
    expect(logged).toContain(
      "handed website its turn back to tell you itself: its window isn't in front",
    );
    // Once per turn: Claude Code calls the Stop hook again when the turn ends anew.
    expect(await switchboard.handBack(report("waiting"))).toBeUndefined();

    // It told the user itself; the end of the turn isn't read out on top, now or later.
    expect(
      await switchboard.deliver({ id: "s", name: "website" }, "The PR is merged.", "reply"),
    ).toBe("said");
    expect(
      await switchboard.finished(report("waiting"), "The PR is merged.", { handedBack: true }),
    ).toBe(false);
    expect(await switchboard.unanswered(report("waiting"))).toBe(false);
    expect(spoken).toEqual(["website says: The PR is merged."]);

    // It decided it can wait: nothing is said, and not later when it waits for the user.
    spoken.length = 0;
    clock += 1000;
    report("working");
    clock += 10_000;
    expect(await switchboard.handBack(report("waiting"))).toBeDefined();
    expect(
      await switchboard.finished(report("waiting"), "Renamed a variable.", { handedBack: true }),
    ).toBe(false);
    expect(await switchboard.unanswered(report("waiting"))).toBe(false);
    expect(spoken).toEqual([]);

    // The user sees it on screen: the turn simply ends.
    screen = { sees: true, why: "its window is in front and you're facing the screen" };
    report("working");
    clock += 10 * 60_000;
    expect(await switchboard.handBack(report("waiting"))).toBeUndefined();

    // An answer to the user's own words is said by Varys as before, not handed back.
    screen = { sees: false, why: "its window isn't in front" };
    await switchboard.tell("is the site up?", "website");
    report("working");
    clock += 10_000;
    expect(await switchboard.handBack(report("waiting"))).toBeUndefined();
  });

  it("still says the outcome when a handed-back turn never comes back", async () => {
    let clock = 0;
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      sees: async () => ({ sees: false, why: "you aren't facing the screen" }),
      log: () => {},
      bundleMs: 1,
      now: () => clock,
    });
    const report = (state: "working" | "waiting") => {
      const agent = agents.update({ sessionId: "s", folder: "/code/website", state });
      if (agent === undefined) throw new Error("no session");
      return agent;
    };
    report("working");
    clock += 10_000;
    expect(await switchboard.handBack(report("waiting"))).toBeDefined();
    // An older Claude Code ends the turn anyway; a minute later it waits for the user.
    expect(await switchboard.unanswered(report("waiting"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["website says: I'm done."]);
  });

  it("offers to bring up a chat that waits on the user, and only says other news", async () => {
    const offered: { name: string; news: string }[] = [];
    const { agents, switchboard, spoken } = setup(undefined, {
      offer: async (agent, news) => {
        offered.push({ name: agent.name, news });
      },
      bundleMs: 1,
    });
    const web = agents.update({ sessionId: "web", state: "approval", needs: "answer" });
    if (web === undefined) throw new Error("no session");
    expect(await switchboard.waitsForAnswer(web)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(offered).toEqual([
      {
        name: "tester in web",
        news: "tester in web says: I have a question for you, waiting in the chat.",
      },
    ]);
    await switchboard.deliver(web, "The build passed", "update");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["tester in web says: The build passed."]);
    expect(offered).toHaveLength(1);
  });

  it("says a chat waits on the user's answer, unless they see that chat on screen", async () => {
    let screen = { sees: true, why: "the chat is in front" };
    const { agents, switchboard, spoken } = setup(undefined, {
      sees: async () => screen,
      bundleMs: 1,
    });
    const web = agents.update({ sessionId: "web", state: "approval", needs: "answer" });
    if (web === undefined) throw new Error("no session");
    expect(await switchboard.waitsForAnswer(web)).toBe(false);
    screen = { sees: false, why: "another window is in front" };
    expect(await switchboard.waitsForAnswer(web)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["tester in web says: I have a question for you, waiting in the chat."]);
  });

  it("doesn't say a held question once the chat has stopped waiting on it", async () => {
    let clock = 0;
    let busy = true;
    const { agents, switchboard, spoken } = setup(undefined, {
      busy: () => busy,
      bundleMs: 1,
      retryMs: 1,
      now: () => clock,
    });
    const web = agents.update({ sessionId: "web", state: "approval", needs: "answer" });
    if (web === undefined) throw new Error("no session");
    // Held for a pause while Varys talks with the user, who answers it in the chat meanwhile.
    expect(await switchboard.waitsForAnswer(web)).toBe(true);
    clock += 5000;
    agents.update({ sessionId: "web", state: "working" });
    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);

    // Held while nobody is here: said as they walk in only if it still waits.
    agents.update({ sessionId: "web", state: "approval", needs: "answer" });
    switchboard.presence(false);
    expect(await switchboard.waitsForAnswer(web)).toBe(true);
    clock += 5000;
    agents.update({ sessionId: "web", state: "waiting" });
    switchboard.presence(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);

    agents.update({ sessionId: "web", state: "approval", needs: "answer" });
    switchboard.presence(false);
    expect(await switchboard.waitsForAnswer(web)).toBe(true);
    switchboard.presence(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([
      "While you were away: tester in web says: I have a question for you, waiting in the chat.",
    ]);
  });

  it("leaves a kept question out of the news once the chat has stopped waiting on it", async () => {
    let clock = 0;
    const { agents, switchboard } = setup(undefined, {
      judge: async () => "asked",
      now: () => clock,
    });
    const web = agents.update({ sessionId: "web", state: "approval", needs: "answer" });
    if (web === undefined) throw new Error("no session");
    await switchboard.waitsForAnswer(web);
    clock += 5000;
    agents.update({ sessionId: "web", state: "working" });
    expect(switchboard.heldNote()).toBe("");
  });

  it("says a chat's answer when the user doesn't see it on screen, and only then", async () => {
    let clock = 0;
    let screen: { sees: boolean; why: string } | undefined = {
      sees: false,
      why: "its window isn't in front",
    };
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const logged: string[] = [];
    const asked: (number | undefined)[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      sees: async (agent) => {
        asked.push(agent.harnessPid);
        return screen;
      },
      log: (line) => logged.push(line),
      bundleMs: 1,
      now: () => clock,
    });
    const report = (state: "working" | "waiting") =>
      agents.update({
        sessionId: "s",
        folder: "/code/website",
        state,
        harness: "claude-code",
        harnessPid: 900,
      });

    // A quick answer in a window behind another: said, however short the turn.
    report("working");
    clock += 10_000;
    expect(await switchboard.finished(report("waiting") as never, "The PR is merged.")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["website says: I'm done. The PR is merged."]);
    expect(asked).toEqual([900]);
    expect(logged).toContain("said website's answer: its window isn't in front");

    // The user looks at it: not said, however long the turn.
    screen = { sees: true, why: "its window is in front and you're facing the screen" };
    report("working");
    clock += 10 * 60_000;
    expect(await switchboard.finished(report("waiting") as never, "The site is live.")).toBe(false);
    expect(logged).toContain(
      "didn't say website's answer: its window is in front and you're facing the screen",
    );

    // Varys can't tell: a quick turn stays on its screen, a long one is said.
    screen = undefined;
    report("working");
    clock += 10_000;
    expect(await switchboard.finished(report("waiting") as never, "Fixed the typo.")).toBe(false);
    report("working");
    clock += 2 * 60_000;
    expect(await switchboard.finished(report("waiting") as never, "Tests pass.")).toBe(true);
  });

  it("brings up a short turn's outcome in the conversation the user is having with Varys", async () => {
    let clock = 0;
    let talking = true;
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      talking: () => talking,
      log: () => {},
      bundleMs: 1,
      now: () => clock,
    });
    const report = (state: "working" | "waiting") =>
      agents.update({ sessionId: "v", folder: "/code/varys", state, harness: "claude-code" });

    // The user typed it while in a conversation with Varys: they listen, so the conversation
    // brings it up, rather than Varys cutting in between their sentences.
    report("working");
    clock += 20_000;
    const done = report("waiting");
    if (done === undefined) throw new Error("no session");
    expect(await switchboard.finished(done, "Last night put 165 commits on main.")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);
    expect(switchboard.heldNote()).toContain(
      "Your Varys chat: I'm done. Last night put 165 commits on main.",
    );

    // Without a conversation open, a quick turn is left to its screen.
    talking = false;
    report("working");
    clock += 20_000;
    expect(await switchboard.finished(report("waiting") as never, "Fixed the typo.")).toBe(false);
  });

  it("says each place's updates in that place, waiting only where the user is busy", async () => {
    const said: { text: string; deviceId: string | undefined }[] = [];
    let officeBusy = true;
    const switchboard = createSwitchboard({
      agents: createAgentRegistry(),
      send: async () => ({ sent: true }),
      speak: async (text, deviceId) => {
        said.push({ text, deviceId });
      },
      busy: (deviceId) => deviceId === "office" && officeBusy,
      log: () => {},
      bundleMs: 1,
      retryMs: 1,
    });
    const website = { id: "a", name: "website" };
    await switchboard.deliver(website, "The build passed", "update", "office");
    await switchboard.deliver({ id: "b", name: "garden" }, "The gate is open", "update", "garage");
    await switchboard.deliver(website, "Deployed", "update", "office");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(said).toEqual([{ text: "garden says: The gate is open.", deviceId: "garage" }]);
    officeBusy = false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(said.at(-1)).toEqual({
      text: "website says: The build passed. Deployed.",
      deviceId: "office",
    });
  });

  it("keeps an update while the user talks in its place, and says it there once they stop", async () => {
    const said: { text: string; deviceId: string | undefined }[] = [];
    let officeQuiet = false;
    const switchboard = createSwitchboard({
      agents: createAgentRegistry(),
      send: async () => ({ sent: true }),
      speak: async (text, deviceId) => {
        said.push({ text, deviceId });
      },
      busy: () => false,
      heard: (deviceId) => (deviceId !== "office" || officeQuiet ? undefined : "user"),
      log: () => {},
      bundleMs: 1,
      retryMs: 1,
    });
    const website = { id: "a", name: "website" };
    expect(
      await switchboard.deliver(website, "I have a question for you", "update", "office"),
    ).toBe("pause");
    await switchboard.deliver({ id: "b", name: "garden" }, "The gate is open", "update", "garage");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(said).toEqual([{ text: "garden says: The gate is open.", deviceId: "garage" }]);
    officeQuiet = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(said.at(-1)).toEqual({
      text: "website says: I have a question for you.",
      deviceId: "office",
    });
  });

  it("counts only the user's voice once it knows it, and any speech until then", () => {
    expect(whoTalked({ you: true }, undefined, 10_000)).toBe("user");
    // A TV talking, once Varys knows the user's voice.
    expect(whoTalked({ you: false }, 0, 10_000)).toBeUndefined();
    expect(whoTalked(undefined, 2000, 10_000)).toBe("someone");
    expect(whoTalked(undefined, 12_000, 10_000)).toBeUndefined();
    expect(whoTalked(undefined, undefined, 10_000)).toBeUndefined();
  });

  it("waits only a few minutes for a voice it can't tell from the user's", async () => {
    const { switchboard, spoken, tick } = setup(undefined, {
      heard: () => "someone",
      bundleMs: 1,
      retryMs: 1,
      unsureWaitMs: 180_000,
    });
    await switchboard.deliver({ id: "web", name: "tester" }, "Deployed", "update");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);
    tick(180_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["tester says: Deployed."]);
  });

  it("doesn't wait for quiet to answer the user, or to tell them what they missed", async () => {
    const { switchboard, spoken } = setup(undefined, {
      heard: () => "user",
      bundleMs: 1,
      retryMs: 1,
    });
    const tester = { id: "web", name: "tester" };
    expect(await switchboard.deliver(tester, "The build is green.", "reply")).toBe("said");
    expect(spoken).toEqual(["tester says: The build is green."]);
    switchboard.presence(false);
    expect(await switchboard.deliver(tester, "Deployed", "update")).toBe("away");
    switchboard.presence(true);
    expect(spoken.at(-1)).toBe("While you were away: tester says: Deployed.");
  });

  it("says a short turn's outcome once the session has waited for the user unseen", async () => {
    let clock = 0;
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      log: () => {},
      bundleMs: 1,
      now: () => clock,
    });
    const report = (state: "working" | "waiting" | "idle") =>
      agents.update({ sessionId: "c", folder: "/code/consulting", state, harness: "claude-code" });

    report("working");
    clock += 15_000;
    const done = report("waiting");
    if (done === undefined) throw new Error("no session");
    expect(await switchboard.finished(done, "The proposal is drafted. Want me to send it?")).toBe(
      false,
    );
    // A minute later Claude Code says it is waiting for the user.
    clock += 60_000;
    const idle = report("idle");
    if (idle === undefined) throw new Error("no session");
    expect(await switchboard.unanswered(idle)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([
      "consulting says: I'm done. The proposal is drafted. Want me to send it?",
    ]);
    // Once per turn.
    expect(await switchboard.unanswered(idle)).toBe(false);
  });

  it("says the headline of a session Varys started for the user, at once, when its turn ends", async () => {
    let clock = 0;
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => false,
      log: () => {},
      now: () => clock,
    });
    // Claude Code printed its short id; the hooks report the whole one.
    switchboard.expectOutcome("7c5dcf5d");
    const report = (state: "working" | "waiting" | "idle") =>
      agents.update({
        sessionId: "7c5dcf5d-aaaa-bbbb",
        folder: "/code/website",
        state,
        harness: "claude-code",
        socket: "/sock/site",
      });
    report("working");
    clock += 20_000;
    const done = report("waiting");
    if (done === undefined) throw new Error("no session");
    const reply =
      "The site has 142 commits. Most are from March, when the blog went in, and the last one fixed the footer. Want the list by month?";
    expect(await switchboard.finished(done, reply)).toBe(true);
    // The headline and its question; the rest stays in the chat.
    expect(spoken).toEqual(["website says: The site has 142 commits. Want the list by month?"]);
    expect(switchboard.lastAnswer()).toMatchObject({ at: clock, question: true });
    expect(switchboard.lastAnswer()?.agent.folder).toBe("/code/website");

    // Once: a quick turn the user types there next is theirs, and isn't read out.
    clock += 30_000;
    report("working");
    clock += 10_000;
    expect(await switchboard.finished(report("waiting") as never, "Done.")).toBe(false);
    expect(spoken).toHaveLength(1);
  });

  it("says a session's answer once the user is free, after the answer to what they asked since", async () => {
    let clock = 0;
    let busy = true;
    const agents = createAgentRegistry({ now: () => clock });
    const spoken: string[] = [];
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async (text) => {
        spoken.push(text);
      },
      busy: () => busy,
      log: () => {},
      now: () => clock,
      retryMs: 1,
    });
    switchboard.expectOutcome("7c5dcf5d");
    const report = (state: "working" | "waiting") =>
      agents.update({
        sessionId: "7c5dcf5d-aaaa-bbbb",
        folder: "/code/website",
        state,
        harness: "claude-code",
        socket: "/sock/site",
      });
    report("working");
    clock += 20_000;
    const done = report("waiting");
    if (done === undefined) throw new Error("no session");
    const said = switchboard.finished(done, "The site has 142 commits. Want the list?");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);
    expect(switchboard.lastAnswer()).toBeUndefined();
    // Varys has said its answer to what the user asked meanwhile.
    clock += 4000;
    const freeAt = clock;
    busy = false;
    expect(await said).toBe(true);
    expect(spoken).toEqual(["website says: The site has 142 commits. Want the list?"]);
    // When it started to be said, which is what the user heard last.
    expect(switchboard.lastAnswer()).toMatchObject({ at: freeAt, question: true });

    // Not forever: after a couple of minutes it is said anyway.
    busy = true;
    expect(await switchboard.deliver(done, "Pushed.", "reply")).toBe("busy");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toHaveLength(1);
    clock += 3 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken.at(-1)).toBe("website says: Pushed.");
  });

  it("makes a short line of a session's last message", () => {
    expect(doneLine(undefined)).toBe("I'm done.");
    expect(doneLine("All green.")).toBe("I'm done. All green.");
    expect(doneLine("Want me to push it?")).toBe("I'm done. Want me to push it?");
  });

  it("names each chat's title when several fit, so Claude can pass words to the right one", async () => {
    const { agents, switchboard, sent } = setup();
    for (const [id, title] of [
      ["g1", "Fix the jump"],
      ["g2", "Garden plans"],
    ] as const) {
      agents.update({ sessionId: id, folder: "/code/game", state: "idle", socket: `/sock/${id}` });
      agents.update({ sessionId: id, state: "idle", title });
    }
    expect(await switchboard.tell("the jump feels floaty", "game")).toBe(
      'Several sessions fit: game ("Fix the jump") is idle; game ("Garden plans") is idle. Use a fuller name.',
    );
    expect(await switchboard.tell("try again", "garden plans")).toBe(
      "Told game; its answer is said when it comes.",
    );
    expect(sent).toEqual([{ socket: "/sock/g2", text: expect.stringContaining("try again") }]);
    // Spoken lines keep the plain name.
    const game = agents.match("garden plans")[0];
    if (game === undefined) throw new Error("no game");
    expect(statusLine(game)).toBe("game is idle.");
    expect(statusLine(game, { titled: true })).toBe('game ("Garden plans") is idle.');
  });

  it("sends everything to the session in focus, and its answers come without its name", async () => {
    const { agents, switchboard, spoken, sent } = setup();
    expect(await switchboard.direct("what failed?")).toBeUndefined();
    expect(await switchboard.tell("hi", "tester", true)).toContain(
      "what they say next goes straight to it",
    );
    sent.length = 0;
    // Its answer is the reply, so Varys says nothing itself.
    expect(await switchboard.direct("what failed last time?")).toBe("");
    expect(words(sent[0]?.text)).toBe("what failed last time?");
    const tester = agents.match("tester")[0];
    if (tester === undefined) throw new Error("no tester");
    await switchboard.finished(tester, "The login test.");
    expect(spoken).toEqual(["The login test."]);
    expect(await switchboard.direct("okay, back to Varys")).toBe("Okay, back with you.");
    expect(switchboard.focus()).toBeUndefined();
    expect(await switchboard.direct("what's the weather?")).toBeUndefined();
  });

  it("stops talking to a session that closed, so what the user says next reaches Varys", async () => {
    let open = true;
    const { switchboard } = setup(() => (open ? { sent: true } : { sent: false, reason: "gone" }));
    await switchboard.tell("hi", "tester", true);
    open = false;
    expect(await switchboard.direct("are you done?")).toBe("tester in web isn't open any more.");
    expect(switchboard.focus()).toBeUndefined();
    expect(await switchboard.direct("what's the weather?")).toBeUndefined();
  });

  it("answers `varys tell` in a sentence", async () => {
    const { switchboard } = setup();
    expect(await switchboard.tell("run the suite", "tester")).toBe(
      "Told tester in web; its answer is said when it comes.",
    );
    expect(await switchboard.tell("hello", "nobody")).toBe(
      "No open session fits that name, and Varys hasn't seen one by that name lately. Open now: tester in web. A chat closed in its app takes messages again once the user opens it there. Varys only knows chats running on this computer: one running in the cloud, on claude.ai or the web, never reaches it.",
    );
  });

  it("says which chats are open when the one named isn't, and whether it closed", async () => {
    const { agents, switchboard } = setup();
    agents.update({
      sessionId: "t",
      folder: "/me/Varys",
      state: "idle",
      title: "Topic One",
      socket: "/sock/t",
    });
    agents.update({
      sessionId: "pr",
      folder: "/me/Varys",
      state: "working",
      task: "check the latest PR",
      socket: "/sock/pr",
    });
    agents.checkOut(undefined, { sessionId: "t" });
    expect(await switchboard.tell("how many contributions today?", "topic one")).toBe(
      'Your Topic One chat isn\'t open any more. Open now: tester in web; Your Varys chat ("check the latest PR"). A chat closed in its app takes messages again once the user opens it there. Varys only knows chats running on this computer: one running in the cloud, on claude.ai or the web, never reaches it.',
    );
  });

  it("keeps fyi news until the user checks on the agents", async () => {
    const { switchboard, spoken } = setup();
    await switchboard.deliver({ id: "web", name: "tester in web" }, "cache is warm", "fyi");
    expect(spoken).toEqual([]);
    expect(switchboard.heldNote()).toContain("tester in web: cache is warm");
    expect(switchboard.heldNote()).toBe("");
  });

  it("leaves news that comes while the user talks with Varys for the conversation to bring up", async () => {
    let talking = true;
    const { switchboard, spoken } = setup(undefined, { bundleMs: 1, talking: () => talking });
    await switchboard.deliver(
      { id: "web", name: "tester in web" },
      "The build is green.",
      "update",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Not said between the user's sentences.
    expect(spoken).toEqual([]);
    const note = switchboard.heldNote();
    expect(note).toContain('opens like "By the way,"');
    expect(note).toContain("bringing that chat up on the screen");
    expect(note).toContain("tester in web: The build is green.");
    expect(switchboard.heldNote()).toBe("");
    // Ending the conversation says nothing more: Claude had it.
    talking = false;
    switchboard.conversationEnded();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);
  });

  it("says what the conversation didn't get to once it ends", async () => {
    let talking = true;
    const { switchboard, spoken } = setup(undefined, { bundleMs: 1, talking: () => talking });
    await switchboard.deliver(
      { id: "web", name: "tester in web" },
      "The build is green.",
      "update",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual([]);
    talking = false;
    switchboard.conversationEnded();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toEqual(["tester in web says: The build is green."]);
  });

  it("bundles lines by agent", () => {
    const web = { id: "web", name: "Claude in web" };
    const api = { id: "api", name: "Claude in api" };
    expect(
      bundle([
        { agent: web, text: "one" },
        { agent: api, text: "two!" },
        { agent: web, text: "three" },
      ]),
    ).toBe("Claude in web says: one. three. Claude in api says: two!");
  });

  it("closes a name with a comma in it with another, so it reads as one name", () => {
    const agent = { id: "c", name: "tester, second run" };
    expect(bundle([{ agent, text: "done" }])).toBe("tester, second run, says: done.");
  });

  it("calls a chat after its place out loud, never after its first words", () => {
    const agent = { id: "c", name: "your Varys chat" };
    expect(bundle([{ agent, text: "the PR is green" }])).toBe(
      "Your Varys chat says: the PR is green.",
    );
    expect(spokenName("your Claude chat")).toBe("Your Claude chat");
    expect(spokenName("website")).toBe("website");
  });

  it("doesn't say what a session does when its name already says it", () => {
    const base = { id: "c", lastActive: 0, state: "working" as const, note: "Fix the zap sound." };
    expect(
      statusLine({ ...base, name: "fix the zap sound in console", topic: "fix the zap sound" }),
    ).toBe("fix the zap sound in console is working.");
    expect(statusLine({ ...base, name: "console", topic: "fix the zap sound" })).toBe(
      "console is working: Fix the zap sound.",
    );
  });

  it("names a session in a folder called Varys so it isn't taken for Varys itself", () => {
    expect(bundle([{ agent: { id: "v", name: "Varys" }, text: "3 tests failed" }])).toBe(
      "Your Varys chat says: 3 tests failed.",
    );
  });
});

describe("a chat's headline", () => {
  it("is a short reply whole, a long one's first sentence, without markdown or paths", () => {
    expect(headline("**PR #212 is green.** Two reviews are open, both on `src/cli/app.ts`.")).toBe(
      "PR #212 is green. Two reviews are open, both on app.ts.",
    );
    expect(
      headline("**PR #212 is green.** Two reviews are open. Both are about `src/cli/app.ts`."),
    ).toBe("PR #212 is green.");
    expect(
      headline("I saved it to ~/Pictures/Varys/contact-one-1.jpg and sent it to Contact One."),
    ).toBe("I saved it to contact-one-1.jpg and sent it to Contact One.");
    expect(headline("")).toBe("");
    expect(headline("```\ncode\n```")).toBe("");
  });

  it("says more than 'Done.' when that is all its first sentence says", () => {
    expect(
      headline("Done. The photo is in Messages, waiting for you to press Send. More here."),
    ).toBe("Done. The photo is in Messages, waiting for you to press Send.");
  });

  it("cuts a long sentence at a word", () => {
    const said = headline(
      `The latest PR splits the conversation code by job, ${"and it moves a lot of small pieces around ".repeat(5)}so it is easier to read.`,
    );
    expect(said.length).toBeLessThanOrEqual(161);
    expect(said).toMatch(/ \w+…$/);
  });

  it("keeps the question it ends on, but not one it asked on the way", () => {
    expect(headline("Is the build green? I checked all of it. Merged. Two reviews are left.")).toBe(
      "Is the build green?",
    );
    expect(headline("The build is green. I merged it. Want me to tell Sam?")).toBe(
      "The build is green. Want me to tell Sam?",
    );
  });

  describe("when the user hears what a chat says unasked", () => {
    const tester = { id: "web", name: "tester in web" };

    it("asks Varys General, and says it now when it says now", async () => {
      const asked: JudgedLine[] = [];
      const { switchboard, spoken } = setup(undefined, {
        judge: async (line) => {
          asked.push(line);
          return "now";
        },
      });
      expect(await switchboard.deliver(tester, "The refactor is done.", "reply")).toBe("said");
      expect(spoken).toEqual(["tester in web says: The refactor is done."]);
      expect(asked).toEqual([
        { agent: "tester in web", text: "The refactor is done.", soon: true },
      ]);
    });

    it("keeps it for when the user asks, when that is the moment", async () => {
      const { switchboard, spoken } = setup(undefined, { judge: async () => "asked" });
      expect(await switchboard.deliver(tester, "The refactor is done.", "reply")).toBe("asked");
      expect(spoken).toEqual([]);
      expect(switchboard.heldNote()).toContain("tester in web: The refactor is done.");
    });

    it("keeps it until the user next walks in, when that is the moment", async () => {
      const { switchboard, spoken } = setup(undefined, { judge: async () => "back" });
      expect(await switchboard.deliver(tester, "The refactor is done.", "update")).toBe("back");
      expect(spoken).toEqual([]);
      switchboard.presence(false);
      switchboard.presence(true);
      expect(spoken).toEqual(["While you were away: tester in web says: The refactor is done."]);
    });

    it("gives what it keeps to Varys General once, for when the user asks what's new", async () => {
      const moments = ["asked", "back"] as const;
      let next = 0;
      const { switchboard, spoken, tick } = setup(undefined, {
        judge: async () => moments[next++],
      });
      tick(21 * 3_600_000 + 40 * 60_000);
      await switchboard.deliver(tester, "Halfway through the tests.", "update");
      await switchboard.deliver(tester, "The refactor is done.", "reply");
      const note = switchboard.heldNote();
      expect(note).toContain("When they ask what's new or what they missed, tell them");
      expect(note).toMatch(
        /- \d\d:\d\d tester in web: Halfway through the tests\.\n- \d\d:\d\d tester in web: The refactor is done\.$/,
      );
      expect(switchboard.heldNote()).toBe("");
      // The line kept for their return is still said as they walk in.
      switchboard.presence(false);
      switchboard.presence(true);
      expect(spoken).toEqual(["While you were away: tester in web says: The refactor is done."]);
    });

    it("says it as the chat marked it when the judge has no answer", async () => {
      const { switchboard, spoken } = setup(undefined, {
        judge: async () => {
          throw new Error("no run");
        },
      });
      expect(await switchboard.deliver(tester, "The refactor is done.", "reply")).toBe("said");
      expect(spoken).toHaveLength(1);
    });

    it("doesn't judge an answer to the user's own words, or anything while nobody is here", async () => {
      let judged = 0;
      const judge = async () => {
        judged += 1;
        return "asked" as const;
      };
      const { switchboard, spoken } = setup(undefined, { judge });
      await switchboard.tell("is the flaky test fixed?", "tester");
      expect(await switchboard.deliver(tester, "It is fixed.", "reply")).toBe("said");
      expect(spoken).toEqual(["tester in web says: It is fixed."]);
      const other = setup(undefined, { judge });
      other.switchboard.presence(false);
      expect(await other.switchboard.deliver(tester, "Done.", "reply")).toBe("away");
      expect(judged).toBe(0);
    });
  });

  describe("a chat's question while nobody is here", () => {
    it("is asked once the user is back, and their answer goes to the chat as a new message", async () => {
      const asked: string[] = [];
      const { agents, switchboard, sent } = setup(undefined, {
        ask: async (agent, question) => {
          asked.push(`${agent.name}: ${question}`);
          return "yes, push it";
        },
      });
      const chat = agents.get("web");
      if (chat === undefined) throw new Error("no chat");
      expect(switchboard.keepQuestion(chat, "Should I push to main?")).toBe(false);
      switchboard.presence(false);
      expect(switchboard.keepQuestion(chat, "Should I push to main?")).toBe(true);
      expect(switchboard.heldNote()).toMatch(/ asks: Should I push to main\?$/);
      expect(asked).toEqual([]);
      switchboard.presence(true);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(asked).toEqual(["tester in web: Should I push to main?"]);
      expect(sent[0]?.socket).toBe("/sock/web");
      expect(words(sent[0]?.text)).toBe("yes, push it.");
    });

    it("leaves the next words to the chat when the user doesn't answer it then", async () => {
      const { agents, switchboard } = setup(undefined, { ask: async () => "" });
      const chat = agents.get("web");
      if (chat === undefined) throw new Error("no chat");
      switchboard.presence(false);
      switchboard.keepQuestion(chat, "Should I push to main?");
      switchboard.presence(true);
      await vi.waitFor(() => expect(switchboard.lastAnswer()?.question).toBe(true));
      expect(switchboard.lastAnswer()?.agent.id).toBe("web");
    });

    it("isn't asked once the user answered in the chat itself, or the chat ended", async () => {
      const asked: string[] = [];
      const { agents, switchboard, sent, tick } = setup(undefined, {
        ask: async (_agent, question) => {
          asked.push(question);
          return "yes";
        },
      });
      agents.update({ sessionId: "second", folder: "/code/api", state: "working", socket: "/s" });
      const web = agents.get("web");
      const api = agents.get("second");
      if (web === undefined || api === undefined) throw new Error("no chat");
      switchboard.presence(false);
      expect(switchboard.keepQuestion(web, "Should I push to main?")).toBe(true);
      expect(switchboard.keepQuestion(api, "Deploy now?")).toBe(true);
      tick(60_000);
      // The user typed their answer into the first chat from their phone; the other one closed.
      agents.update({ sessionId: "web", state: "working" });
      agents.checkOut("second");
      expect(switchboard.heldNote()).toBe("");
      switchboard.presence(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asked).toEqual([]);
      expect(sent).toEqual([]);
    });

    it("keeps nothing for a chat that can't take messages", () => {
      const { agents, switchboard } = setup(undefined, { ask: async () => "yes" });
      const old = agents.get("old");
      if (old === undefined) throw new Error("no chat");
      switchboard.presence(false);
      expect(switchboard.keepQuestion(old, "Go on?")).toBe(false);
    });

    it("sends what the user says next to a chat whose question went unanswered", () => {
      const { agents, switchboard } = setup();
      const chat = agents.get("web");
      if (chat === undefined) throw new Error("no chat");
      switchboard.awaitAnswer(chat, "Should I push it?");
      expect(switchboard.lastAnswer()).toMatchObject({
        question: true,
        text: "Should I push it?",
        agent: { id: "web" },
      });
    });
  });
});
