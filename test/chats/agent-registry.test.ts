import { describe, expect, it } from "vitest";
import type { OpenSession } from "../../src/agents/kind.js";
import { agentName, createAgentRegistry, taskWords } from "../../src/chats/agent-registry.js";

const app = { id: "a1", name: "Claude in my-app" };
const site = { id: "a2", name: "Claude in website" };

describe("agent registry", () => {
  it("finds the session the user names, or the one that spoke last", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.update({ sessionId: "s1", folder: "/code/my-app", state: "idle", socket: "/s1" });
    clock = 5;
    registry.update({ sessionId: "s2", folder: "/code/website", state: "idle", socket: "/s2" });
    expect(registry.match().map((agent) => agent.name)).toEqual(["website"]);
    clock = 10;
    registry.spoke({ id: "s1", name: "my-app" });

    expect(registry.match().map((agent) => agent.name)).toEqual(["my-app"]);
    expect(registry.match("the website one").map((agent) => agent.name)).toEqual(["website"]);
    expect(registry.match("nobody")).toEqual([]);
  });

  it("gives back every session that fits a name, so the user can say which", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder: "/code/game", state: "working", socket: "/s1" });
    registry.update({ sessionId: "s2", folder: "/code/game", state: "idle", socket: "/s2" });
    registry.update({ sessionId: "s3", folder: "/code/game-site", state: "idle" });
    expect(registry.match("game").map((agent) => agent.sessionId)).toEqual(["s1", "s2"]);
    expect(registry.match("game site").map((agent) => agent.sessionId)).toEqual(["s3"]);
  });

  it("prefers an exact name to one that only contains it", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: { id: "a1", name: "game" }, folder: "/code/game" });
    registry.checkIn({ agent: { id: "a2", name: "game" }, folder: "/code/game", name: "tester" });
    expect(registry.match("game").map((agent) => agent.id)).toEqual(["a1"]);
    expect(registry.match("tester").map((agent) => agent.id)).toEqual(["a2"]);
  });

  it("drops sessions that stopped checking in", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, staleMs: 1000 });
    registry.checkIn({ agent: app });
    expect(registry.list()).toHaveLength(1);
    clock = 5000;
    expect(registry.list()).toEqual([]);
  });
});

describe("sessions from hooks", () => {
  const hour = 3_600_000;

  it("knows each session from its hooks alone, by id, with its folder, state and last line", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.update({
      sessionId: "s1",
      folder: "/code/my-game",
      state: "idle",
      event: "SessionStart",
      harness: "claude-code",
      socket: "/tmp/s1.sock",
    });
    clock = 1000;
    registry.update({ sessionId: "s2", folder: "/code/api", state: "working", note: "Fix it." });
    clock = 2000;
    registry.update({ sessionId: "s1", state: "working", note: "Make the jump higher." });
    clock = 3000;
    registry.update({ sessionId: "s1", state: "waiting", note: "Jump is 20% higher." });
    registry.update({ sessionId: "s2", state: "approval", note: "Needs your permission." });

    expect(registry.list()).toEqual([
      {
        id: "s1",
        name: "my-game",
        sessionId: "s1",
        folder: "/code/my-game",
        harness: "claude-code",
        socket: "/tmp/s1.sock",
        state: "waiting",
        note: "Jump is 20% higher.",
        lastActive: 3000,
        // When its turn began, so a long one is said when it ends.
        workingSince: 2000,
      },
      {
        id: "s2",
        name: "api",
        sessionId: "s2",
        folder: "/code/api",
        state: "approval",
        note: "Needs your permission.",
        lastActive: 3000,
        workingSince: 1000,
      },
    ]);
    // A report that can't say which session it is adds nothing.
    expect(registry.update({ state: "working" })).toBeUndefined();
  });

  it("keeps ended sessions for 'the last 5 hours', and forgets them after a day", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.update({ sessionId: "old", folder: "/code/site", state: "working" });
    clock = 2 * hour;
    registry.update({ sessionId: "game", folder: "/code/game", state: "working" });
    clock = 3 * hour;
    registry.checkOut(undefined, { sessionId: "game" });
    clock = 6 * hour;
    registry.update({ sessionId: "api", folder: "/code/api", state: "waiting" });

    expect(registry.list().map((agent) => agent.name)).toEqual(["site", "api"]);
    expect(registry.active(5 * hour).map((agent) => [agent.name, agent.state])).toEqual([
      ["api", "waiting"],
      ["game", "ended"],
    ]);

    clock = 28 * hour;
    expect(registry.active(30 * hour).map((agent) => agent.name)).toEqual(["api"]);
  });

  it("starts again under the same id after it ended, e.g. on resume", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder: "/code/game", state: "waiting" });
    registry.checkOut(undefined, { sessionId: "s1" });
    expect(registry.list()).toEqual([]);
    registry.update({ sessionId: "s1", folder: "/code/game", state: "idle" });
    expect(registry.list()).toMatchObject([{ id: "s1", state: "idle" }]);
  });

  it("follows a session through /clear by its process", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder: "/code/game", harnessPid: 10, state: "waiting" });
    expect(
      registry.update({ sessionId: "s2", folder: "/code/game", harnessPid: 10, state: "idle" }),
    ).toMatchObject({ id: "s1", sessionId: "s2" });
    expect(registry.list()).toHaveLength(1);
  });

  it("keeps a session that went on after /clear when its old chat is resumed elsewhere", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder: "/code/game", harnessPid: 10, state: "working" });
    registry.update({ sessionId: "s2", folder: "/code/game", harnessPid: 10, state: "idle" });
    registry.update({ sessionId: "s2", harnessPid: 10, state: "working", task: "fix the jump" });
    // `claude --resume s1` in another terminal.
    registry.update({ sessionId: "s1", folder: "/code/game", harnessPid: 20, state: "idle" });
    expect(registry.list().map((agent) => [agent.sessionId, agent.state, agent.topic])).toEqual([
      ["s2", "working", "fix the jump"],
      ["s1", "idle", undefined],
    ]);
  });

  it("tells two sessions in one folder apart by their process", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder: "/code/game", harnessPid: 10, state: "working" });
    registry.update({ sessionId: "s2", folder: "/code/game", harnessPid: 20, state: "working" });
    registry.update({ sessionId: "s2", harnessPid: 20, state: "waiting" });
    expect(registry.list().map((agent) => [agent.sessionId, agent.state])).toEqual([
      ["s1", "working"],
      ["s2", "waiting"],
    ]);
  });

  it("calls a desktop app chat with no project after its agent, never its first words", () => {
    const registry = createAgentRegistry();
    const folder = "/Users/me/.claude/scratch-2026-10-21-7946ef";
    registry.update({ sessionId: "c1", folder, state: "idle", harness: "claude-code" });
    expect(registry.get("c1")?.name).toBe("your Claude chat");
    registry.update({ sessionId: "c1", state: "working", task: "Take a photo with Varys" });
    registry.update({ sessionId: "c1", state: "working", task: "Now send it to me" });
    expect(registry.get("c1")).toMatchObject({
      name: "your Claude chat",
      topic: "take a photo with",
    });
  });

  it("lists sessions known before a restart until their hooks say more", () => {
    let clock = 30 * hour;
    const registry = createAgentRegistry({ now: () => clock });
    registry.restore([
      {
        id: "s1",
        name: "tester in game",
        ownName: "tester",
        sessionId: "s1",
        folder: "/code/game",
        state: "waiting",
        lastActive: 29 * hour,
      },
      { id: "s2", name: "api", sessionId: "s2", folder: "/code/api", lastActive: 2 * hour },
    ]);
    expect(registry.list()).toMatchObject([{ id: "s1", name: "tester in game" }]);
    clock = 31 * hour;
    registry.update({ sessionId: "s1", state: "working" });
    expect(registry.list()).toMatchObject([{ id: "s1", name: "tester in game", state: "working" }]);
  });
});

describe("sessions that closed without a word", () => {
  const minute = 60_000;

  it("lets sessions from before a restart go unless they check in or report again", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.restore([
      { id: "a1", name: "your Varys chat", folder: "/me/Varys", state: "idle", lastActive: 0 },
      { id: "s2", name: "game", sessionId: "s2", folder: "/code/game", lastActive: 0 },
      { id: "s3", name: "api", sessionId: "s3", folder: "/code/api", lastActive: 0 },
    ]);
    expect(registry.list()).toHaveLength(3);
    clock = 0.5 * minute;
    // Still open: its MCP server checks in again, and the other's hooks report.
    registry.checkIn({ agent: { id: "a1", name: "Varys" }, folder: "/me/Varys" });
    registry.update({ sessionId: "s2", state: "working" });
    clock = 4 * minute;
    registry.checkIn({ agent: { id: "a1", name: "Varys" }, folder: "/me/Varys" });
    expect(registry.list().map((agent) => agent.id)).toEqual(["a1", "s2"]);
    expect(registry.match("api")).toEqual([]);
    // One that went quiet comes back as soon as it reports.
    registry.update({ sessionId: "s3", state: "working" });
    expect(registry.match("api")).toMatchObject([{ id: "s3", state: "working" }]);
  });

  it("finds a session the user names that has closed, the latest when several fit", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.update({ sessionId: "s1", folder: "/me/Varys", state: "idle", title: "Topic One" });
    registry.update({ sessionId: "s2", folder: "/code/game", state: "idle" });
    clock = 10;
    registry.checkOut(undefined, { sessionId: "s1" });
    expect(registry.match("topic one")).toEqual([]);
    expect(registry.ended("topic one")).toMatchObject({ sessionId: "s1", state: "ended" });
    expect(registry.ended("game")).toBeUndefined();
    expect(registry.ended("nobody")).toBeUndefined();
  });

  it("ends a session whose agent process is gone", () => {
    const running = new Set([10, 20]);
    // One clock time for all three, so the list of recent sessions keeps the order they came in.
    const registry = createAgentRegistry({ alive: (pid) => running.has(pid), now: () => 0 });
    registry.update({ sessionId: "s1", folder: "/code/game", harnessPid: 10, state: "idle" });
    registry.update({ sessionId: "s2", folder: "/code/api", harnessPid: 20, state: "idle" });
    registry.update({ sessionId: "s3", folder: "/code/web", state: "idle" });
    running.delete(10);
    expect(registry.list().map((agent) => agent.sessionId)).toEqual(["s2", "s3"]);
    expect(registry.match("game")).toEqual([]);
    expect(registry.active(60_000)).toMatchObject([
      { sessionId: "s1", state: "ended" },
      { sessionId: "s2" },
      { sessionId: "s3" },
    ]);
  });

  it("never lets a new session take over a chat from before a restart in its folder", () => {
    const registry = createAgentRegistry({ now: () => 0 });
    registry.restore([
      {
        id: "old",
        name: "your Topic One chat",
        title: "Topic One",
        sessionId: "s-old",
        socket: "/old.sock",
        folder: "/me/Varys",
        state: "idle",
        lastActive: 0,
      },
    ]);
    registry.checkIn({ agent: { id: "new", name: "Varys" }, folder: "/me/Varys", harnessPid: 30 });
    expect(registry.get("old")).toMatchObject({ title: "Topic One", socket: "/old.sock" });
    expect(registry.get("new")).toMatchObject({ name: "your Varys chat" });
    expect(registry.get("new")?.socket).toBeUndefined();
  });
});

describe("agent check-in and status", () => {
  const folder = "/work/my-app";

  it("joins a session's MCP check-in to the session its hooks reported", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder, harnessPid: 10, state: "working" });
    registry.update({ sessionId: "s2", folder, harnessPid: 20, state: "waiting" });
    registry.checkIn({ agent: { id: "a2", name: "my-app" }, folder, harnessPid: 20 });

    expect(registry.list()).toMatchObject([
      { id: "s1", sessionId: "s1", state: "working" },
      { id: "a2", sessionId: "s2", state: "waiting" },
    ]);
  });

  it("joins hook reports to a session that checked in first", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: app, folder, harnessPid: 10 });
    registry.checkIn({ agent: { id: "a3", name: "my-app" }, folder, harnessPid: 20 });
    registry.update({ sessionId: "s2", folder, harnessPid: 20, state: "working" });
    registry.update({ sessionId: "s1", folder, harnessPid: 10, state: "working" });
    registry.update({ sessionId: "s2", state: "approval", note: "Needs your permission." });
    registry.update({ sessionId: "s1", state: "waiting", note: "Docs are done." });

    expect(registry.list()).toMatchObject([
      { id: "a1", sessionId: "s1", state: "waiting", note: "Docs are done." },
      { id: "a3", sessionId: "s2", state: "approval", note: "Needs your permission." },
    ]);

    registry.checkOut(undefined, { sessionId: "s2" });
    registry.checkOut("a1");
    expect(registry.list()).toEqual([]);
  });

  it("matches a hook by folder when there is no process to go by", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: site, folder: "/work/website" });
    expect(registry.update({ folder: "/work/website", state: "working" })).toMatchObject(site);
    expect(registry.update({ folder: "/work/elsewhere", state: "working" })).toMatchObject({
      name: "elsewhere",
    });
    expect(registry.list()).toHaveLength(2);
  });

  it("adds a name the session or the user picked to its folder name", () => {
    const registry = createAgentRegistry();
    expect(
      registry.checkIn({
        agent: { id: "a1", name: "my-app" },
        folder,
        name: "Zapper",
        role: "Fixes the zap",
      }),
    ).toEqual({ id: "a1", name: "Zapper in my-app" });
    registry.update({ folder, state: "working", task: "fix it" });
    // Later calls carry the old name; the registry keeps the new one.
    registry.spoke(app);
    expect(registry.list()[0]).toMatchObject({ name: "Zapper in my-app", role: "Fixes the zap" });

    expect(registry.rename("zapper", "console")).toBe("Zapper in my-app");
    expect(registry.rename("nobody", "X")).toBeUndefined();
    expect(registry.match("the console one")).toMatchObject([{ id: "a1" }]);
    expect(registry.rename("console", "my-app tester")).toBe("console in my-app");
    expect(registry.get("a1")?.name).toBe("my-app tester");
  });

  it("ends a session that missed its heartbeat", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, staleMs: 1000 });
    registry.checkIn({ agent: site });
    clock = 900;
    registry.checkIn({ agent: site });
    clock = 1800;
    expect(registry.list()).toHaveLength(1);
    clock = 3000;
    expect(registry.list()).toEqual([]);
    expect(registry.active(10_000)).toMatchObject([{ id: "a2", state: "ended" }]);
  });

  it("takes a few words of a request as its task", () => {
    expect(taskWords("Can you fix the zap sound in the console?")).toBe("fix the zap sound");
    expect(taskWords("Refactor `src/cli`")).toBe("refactor src cli");
  });

  it("skips context an app put in front of the request", () => {
    expect(
      taskWords(
        "<system-reminder>\nThe user started a new chat.\n</system-reminder>\nTake a photo with Varys",
      ),
    ).toBe("take a photo with");
  });

  it("names a session after its folder, or just its harness in a desktop scratch folder", () => {
    expect(agentName("Claude", "/Users/me/my-app")).toBe("my-app");
    expect(agentName("Claude", "/Users/me/.claude/scratch-2026-10-21-7946ef")).toBe("Claude");
  });

  it("never names a session after Varys, which would sound like Varys itself", () => {
    expect(agentName("Claude", "/Users/me/Varys")).toBe("Claude");
    expect(agentName("Codex", "/Users/me/.varys")).toBe("Codex");
    expect(agentName("Claude", "/Users/me/Varys General")).toBe("Claude");
    expect(agentName("Claude", "/Users/me/varys-test")).toBe("Claude");
    expect(agentName("Claude", "/Users/me/various")).toBe("various");
  });

  it("calls sessions in a folder named after Varys your Varys chat, told apart by topic", () => {
    const registry = createAgentRegistry();
    const folder = "/Users/me/Varys";
    const hooks = { folder, harness: "claude-code" as const };
    registry.update({ sessionId: "v1", harnessPid: 1, state: "idle", ...hooks });
    registry.update({ sessionId: "v2", harnessPid: 2, state: "idle", ...hooks });
    registry.update({ sessionId: "v3", state: "idle", folder: "/Users/me/.varys" });
    registry.update({ sessionId: "v1", state: "working", task: "Fix the zap sound, please" });
    // Words Varys's Claude wrote for a chat aren't a name: "Claude, the user said could".
    registry.update({ sessionId: "v2", state: "working", task: "The user said: could you look" });
    registry.update({ sessionId: "v1", state: "working", task: "Now push it" });
    expect(registry.list().map((agent) => [agent.name, agent.topic])).toEqual([
      ["your Varys chat", "fix the zap sound"],
      ["your Varys chat", "the user said could"],
      ["your Varys chat", undefined],
    ]);
    // Its topic tells it apart, and "the Varys chat" said whole means them all.
    expect(registry.match("the zap sound").map((agent) => agent.sessionId)).toEqual(["v1"]);
    expect(registry.match("my Varys chat")).toHaveLength(3);
    // "Varys" alone is Varys itself, not a chat in its folder.
    expect(registry.match("Varys")).toEqual([]);

    // An MCP server started before an update still checks in as "Varys".
    expect(registry.checkIn({ agent: { id: "m1", name: "Varys" }, folder, harnessPid: 2 })).toEqual(
      { id: "m1", name: "your Varys chat" },
    );
  });

  it("calls a chat in a folder named after Varys by its title in the user's list of chats", () => {
    const registry = createAgentRegistry();
    const folder = "/Users/me/Varys";
    registry.update({ sessionId: "t1", harnessPid: 1, folder, state: "idle" });
    registry.update({ sessionId: "t2", harnessPid: 2, folder, state: "idle" });
    registry.update({ sessionId: "t3", harnessPid: 3, folder, state: "idle" });
    registry.update({ sessionId: "t1", state: "working", title: " Garden  plans " });
    // A copy of a day chat: its comma would read as the end of the name.
    registry.update({ sessionId: "t2", state: "idle", title: "Varys, Thursday Nov 12" });
    expect(registry.list().map((agent) => [agent.name, agent.title])).toEqual([
      ["your Garden plans chat", "Garden plans"],
      ["your Varys Thursday Nov 12 chat", "Varys, Thursday Nov 12"],
      ["your Varys chat", undefined],
    ]);
    // Each is told apart by its title, said with or without "chat".
    expect(registry.match("Garden plans").map((agent) => agent.sessionId)).toEqual(["t1"]);
    expect(registry.match("your Garden plans chat").map((agent) => agent.sessionId)).toEqual([
      "t1",
    ]);
    expect(registry.match("the Thursday chat").map((agent) => agent.sessionId)).toEqual(["t2"]);
    // "Varys" alone is still Varys itself.
    expect(registry.match("Varys")).toEqual([]);
    // A later report without a title keeps the one it has.
    registry.update({ sessionId: "t1", state: "waiting" });
    expect(registry.get(registry.match("Garden plans")[0]?.id ?? "")?.name).toBe(
      "your Garden plans chat",
    );
  });

  it("keeps a project chat's folder name, and answers to its title too", () => {
    const registry = createAgentRegistry();
    const folder = "/Users/me/website";
    registry.update({
      sessionId: "w1",
      harnessPid: 1,
      folder,
      state: "idle",
      title: "Fix the zap sound",
    });
    registry.update({
      sessionId: "w2",
      harnessPid: 2,
      folder,
      state: "idle",
      title: "Review the PR",
    });
    expect(registry.list().map((agent) => agent.name)).toEqual(["website", "website"]);
    expect(registry.match("website")).toHaveLength(2);
    expect(registry.match("the zap sound").map((agent) => agent.sessionId)).toEqual(["w1"]);
  });

  it("tells a chat Varys started apart by the name it gave it, before or after its hooks report", () => {
    const registry = createAgentRegistry();
    const folder = "/Users/me/Varys";
    // Claude Code's short id: the start of the session's whole id.
    registry.title("7c5dcf5d", "check the latest PR");
    registry.update({
      sessionId: "7c5dcf5d-full",
      folder,
      state: "working",
      task: "The user said: Could you check the latest PR in the Varys repo?",
    });
    registry.update({ sessionId: "e1", folder, state: "working", task: "I think you have it" });
    registry.title("e1", "  fix   the tests ");
    expect(registry.list().map((agent) => [agent.name, agent.topic])).toEqual([
      ["your Varys chat", "check the latest PR"],
      ["your Varys chat", "fix the tests"],
    ]);
    expect(registry.match("the latest PR chat").map((agent) => agent.sessionId)).toEqual([
      "7c5dcf5d-full",
    ]);
    // A title for another session leaves these alone.
    registry.title("ffff", "something else");
    expect(registry.get("e1")?.topic).toBe("fix the tests");
  });

  it("names a session after its agent when only its MCP server found which agent it is", () => {
    const registry = createAgentRegistry();
    const { name } = registry.checkIn({
      agent: { id: "m1", name: "Varys" },
      folder: "/Users/me/.claude/scratch-2026-10-21-7946ef",
      harnessPid: 3,
      harness: "codex",
    });
    expect(name).toBe("your Codex chat");
    expect(registry.get("m1")?.harness).toBe("codex");
  });

  it("keeps the first request of every session, and a session's name across a restart", () => {
    const registry = createAgentRegistry();
    registry.update({
      sessionId: "g1",
      folder: "/code/game",
      state: "working",
      task: "Fix the jump",
    });
    registry.update({
      sessionId: "v1",
      folder: "/me/Varys",
      state: "working",
      task: "Fix the zap",
    });
    const before = registry.list();
    expect(before).toMatchObject([
      { name: "game", topic: "fix the jump" },
      { name: "your Varys chat", topic: "fix the zap" },
    ]);

    const after = createAgentRegistry();
    after.restore(before);
    expect(after.list()).toMatchObject([
      { name: "game", topic: "fix the jump" },
      { name: "your Varys chat", topic: "fix the zap" },
    ]);
    // A session listed by an older Varys, as "Varys", is called after its place instead.
    const older = createAgentRegistry();
    older.restore([
      {
        id: "v2",
        name: "Varys",
        sessionId: "v2",
        folder: "/me/Varys",
        harness: "claude-code",
        lastActive: Date.now(),
      },
    ]);
    expect(older.list()).toMatchObject([{ name: "your Varys chat" }]);
  });
});

describe("sessions from an agent's own list", () => {
  it("adds sessions no hook has reported, named after their folder", () => {
    const registry = createAgentRegistry();
    registry.census("claude-code", [
      { sessionId: "s1", folder: "/code/my-app", state: "working", pid: 11 },
      {
        sessionId: "s2",
        folder: "/code/website",
        state: "approval",
        needs: "permission",
      },
    ]);
    expect(
      registry.list().map(({ name, state, note, harness, sessionId }) => ({
        name,
        state,
        note,
        harness,
        sessionId,
      })),
    ).toEqual([
      {
        name: "my-app",
        state: "working",
        note: undefined,
        harness: "claude-code",
        sessionId: "s1",
      },
      {
        name: "website",
        state: "approval",
        note: "Needs your permission.",
        harness: "claude-code",
        sessionId: "s2",
      },
    ]);
  });

  it("keeps what hooks said of a session at rest, and takes from the list whether it works or needs the user", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.update({
      sessionId: "s1",
      folder: "/code/app",
      state: "waiting",
      note: "Fixed the bug.",
      socket: "/s1",
    });
    clock = 10;
    registry.census("claude-code", [{ sessionId: "s1", folder: "/code/app", state: "idle" }]);
    expect(registry.find("app")).toMatchObject({
      state: "waiting",
      note: "Fixed the bug.",
      socket: "/s1",
    });

    clock = 20;
    registry.census("claude-code", [
      { sessionId: "s1", folder: "/code/app", state: "approval", needs: "answer" },
    ]);
    expect(registry.find("app")).toMatchObject({
      state: "approval",
      needs: "answer",
      note: "Has a question for you.",
    });

    // The user answered in the terminal, and no hook said so.
    clock = 30;
    registry.census("claude-code", [{ sessionId: "s1", folder: "/code/app", state: "working" }]);
    expect(registry.find("app")).toMatchObject({ state: "working", workingSince: 30 });
  });

  it("lets a hook that spoke after the list was read win", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.census("claude-code", [{ sessionId: "s1", folder: "/code/app", state: "working" }]);
    const readAt = 10;
    clock = 12;
    registry.update({ sessionId: "s1", state: "approval", note: "Needs your permission." });
    clock = 14;
    registry.census(
      "claude-code",
      [{ sessionId: "s1", folder: "/code/app", state: "working" }],
      readAt,
    );
    expect(registry.find("app")?.state).toBe("approval");
  });

  it("keeps a session ended by its hook after the list was read ended", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    registry.update({ sessionId: "s1", folder: "/code/app", state: "working", harness: "codex" });
    // The list is read at 10; the session's SessionEnd hook comes before it is taken in.
    const readAt = 10;
    clock = 12;
    registry.checkOut(undefined, { sessionId: "s1" });
    clock = 14;
    registry.census("codex", [{ sessionId: "s1", folder: "/code/app", state: "working" }], readAt);
    expect(registry.list()).toEqual([]);
  });

  it("finds a session by its process when its id changed, and calls it by the agent's name for it", () => {
    const registry = createAgentRegistry();
    registry.update({
      sessionId: "old",
      folder: "/code/Varys",
      harnessPid: 11,
      state: "idle",
      socket: "/s",
    });
    registry.census("claude-code", [
      { sessionId: "new", folder: "/code/Varys", pid: 11, state: "idle", name: "garden plans" },
    ]);
    const listed = registry.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      sessionId: "new",
      socket: "/s",
      name: "your garden plans chat",
    });
  });

  it("ends the sessions it listed that are gone from the list, and only that agent's", () => {
    const registry = createAgentRegistry();
    registry.census("claude-code", [
      { sessionId: "s1", folder: "/code/app", state: "idle" },
      { sessionId: "s2", folder: "/code/site", state: "idle" },
    ]);
    registry.update({ sessionId: "c1", folder: "/code/api", state: "idle", harness: "codex" });
    registry.update({
      sessionId: "h1",
      folder: "/code/game",
      state: "idle",
      harness: "claude-code",
    });
    const { ended } = registry.census("claude-code", [
      { sessionId: "s1", folder: "/code/app", state: "idle" },
    ]);
    expect(ended.map((agent) => agent.sessionId)).toEqual(["s2"]);
    expect(
      registry
        .list()
        .map((agent) => agent.sessionId)
        .sort(),
    ).toEqual(["c1", "h1", "s1"]);
  });

  it("keeps a session from before a restart that the list still shows", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, restoredMs: 1000 });
    registry.restore([
      {
        id: "s1",
        name: "app",
        folder: "/code/app",
        sessionId: "s1",
        harness: "claude-code",
        lastActive: 0,
        state: "idle",
      },
    ]);
    clock = 500;
    registry.census("claude-code", [{ sessionId: "s1", folder: "/code/app", state: "idle" }]);
    clock = 5000;
    expect(registry.list().map((agent) => agent.sessionId)).toEqual(["s1"]);
  });

  it("says which sessions have just asked the user a question, once", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    const asking = {
      sessionId: "s1",
      folder: "/code/app",
      state: "approval" as const,
      needs: "answer" as const,
    };
    clock = 10;
    expect(registry.census("codex", [asking]).asking.map((agent) => agent.name)).toEqual(["app"]);
    clock = 20;
    expect(registry.census("codex", [asking]).asking).toEqual([]);
    // A permission prompt is asked out loud by its hook, not here.
    clock = 30;
    const permission: OpenSession = {
      ...asking,
      sessionId: "s2",
      folder: "/code/site",
      needs: "permission",
    };
    expect(registry.census("codex", [permission]).asking).toEqual([]);
    // The same session asks a question once that is through.
    clock = 40;
    expect(
      registry.census("codex", [{ ...asking, sessionId: "s2" }]).asking.map((agent) => agent.name),
    ).toEqual(["site"]);
  });

  it("says what a session waits on in words written once", () => {
    const registry = createAgentRegistry();
    registry.update({
      sessionId: "s1",
      folder: "/code/app",
      state: "approval",
      needs: "permission",
    });
    expect(registry.find("app")).toMatchObject({
      needs: "permission",
      note: "Needs your permission.",
    });
    registry.update({ sessionId: "s1", state: "waiting", failed: true });
    expect(registry.find("app")).toMatchObject({
      needs: undefined,
      failed: true,
      note: "Stopped because of an error.",
    });
    registry.update({ sessionId: "s1", state: "working", note: "Try again." });
    expect(registry.find("app")).toMatchObject({ failed: undefined, note: "Try again." });
  });
});
