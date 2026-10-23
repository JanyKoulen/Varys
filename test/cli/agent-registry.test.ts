import { describe, expect, it } from "vitest";
import { agentName, createAgentRegistry, taskWords } from "../../src/cli/agent-registry.js";

const app = { id: "a1", name: "Claude in my-app" };
const site = { id: "a2", name: "Claude in website" };

describe("agent registry", () => {
  it("passes a message to the agent that spoke last, or the one named", async () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    const appPoll = registry.poll(app, 1000);
    const sitePoll = registry.poll(site, 1000);
    registry.spoke(site);
    clock = 10;
    registry.spoke(app);

    expect(registry.tell("the zap is still there")).toEqual({ ...app, delivered: true });
    expect(await appPoll).toEqual(["the zap is still there"]);

    expect(registry.tell("deploy it", "the website one")).toEqual({ ...site, delivered: true });
    expect(await sitePoll).toEqual(["deploy it"]);
  });

  it("keeps messages until the agent polls, and drops agents that stopped polling", async () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, staleMs: 1000 });
    expect(registry.tell("anyone?")).toBeUndefined();
    await registry.poll(app, 0);
    registry.tell("one");
    registry.tell("two");
    expect(await registry.poll(app, 1000)).toEqual(["one", "two"]);
    clock = 5000;
    expect(registry.list()).toEqual([]);
  });

  it("answers a waiting poll when it is cancelled", async () => {
    const registry = createAgentRegistry();
    const stop = new AbortController();
    const poll = registry.poll(app, 60_000, stop.signal);
    stop.abort();
    expect(await poll).toEqual([]);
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
        canReceive: false,
      },
      {
        id: "s2",
        name: "api",
        sessionId: "s2",
        folder: "/code/api",
        state: "approval",
        note: "Needs your permission.",
        lastActive: 3000,
        canReceive: false,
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

  it("names a desktop app chat with no project after its first request", () => {
    const registry = createAgentRegistry();
    const folder = "/Users/me/.claude/scratch-2026-10-21-7946ef";
    registry.update({ sessionId: "c1", folder, state: "idle", harness: "claude-code" });
    expect(registry.get("c1")?.name).toBe("Claude");
    registry.update({ sessionId: "c1", state: "working", task: "Take a photo with Varys" });
    registry.update({ sessionId: "c1", state: "working", task: "Now send it to me" });
    expect(registry.get("c1")?.name).toBe("Claude, take a photo with");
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

describe("agent check-in and status", () => {
  const folder = "/work/my-app";

  it("joins a session's MCP check-in to the session its hooks reported", () => {
    const registry = createAgentRegistry();
    registry.update({ sessionId: "s1", folder, harnessPid: 10, state: "working" });
    registry.update({ sessionId: "s2", folder, harnessPid: 20, state: "waiting" });
    registry.checkIn({
      agent: { id: "a2", name: "my-app" },
      folder,
      harnessPid: 20,
      canReceive: true,
    });

    expect(registry.list()).toMatchObject([
      { id: "s1", sessionId: "s1", state: "working", canReceive: false },
      { id: "a2", sessionId: "s2", state: "waiting", canReceive: true },
    ]);
    expect(registry.tell("run the tests")).toMatchObject({ id: "a2", delivered: true });
  });

  it("joins hook reports to a session that checked in first", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: app, folder, harnessPid: 10, canReceive: true });
    registry.checkIn({
      agent: { id: "a3", name: "my-app" },
      folder,
      harnessPid: 20,
      canReceive: true,
    });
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
    registry.checkIn({ agent: site, folder: "/work/website", canReceive: false });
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
        canReceive: true,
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
    expect(registry.tell("hi", "the console one")).toMatchObject({ id: "a1", delivered: true });
    expect(registry.rename("console", "my-app tester")).toBe("console in my-app");
    expect(registry.get("a1")?.name).toBe("my-app tester");
  });

  it("doesn't pass messages to sessions that can't take them", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: site, canReceive: false });
    registry.spoke(site);
    expect(registry.tell("deploy it")).toBeUndefined();
    expect(registry.tell("deploy it", "website")).toEqual({ ...site, delivered: false });
    registry.checkIn({ agent: app, canReceive: true });
    expect(registry.tell("deploy it")).toEqual({ ...app, delivered: true });
  });

  it("ends a session that missed its heartbeat", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, staleMs: 1000 });
    registry.checkIn({ agent: site, canReceive: false });
    clock = 900;
    registry.checkIn({ agent: site, canReceive: false });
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
});
