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

describe("agent check-in and status", () => {
  const folder = "/work/my-app";

  it("lists sessions, names them from their first task and follows their hooks", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: app, folder, harnessPid: 10, canReceive: true });
    registry.checkIn({
      agent: { id: "a3", name: "Claude in my-app" },
      folder,
      harnessPid: 20,
      canReceive: true,
    });

    // Two sessions in one folder: the hook's process tells them apart.
    registry.update({
      sessionId: "s2",
      folder,
      harnessPid: 20,
      state: "working",
      task: "Please fix the zap sound in the console",
    });
    registry.update({
      sessionId: "s1",
      folder,
      harnessPid: 10,
      state: "working",
      task: "Write the docs",
    });
    registry.update({ sessionId: "s2", state: "waiting", note: "Needs your permission." });
    // Only the first task names a session.
    registry.update({
      sessionId: "s1",
      state: "done",
      note: "Docs are done.",
      task: "Now ship it",
    });

    expect(registry.list()).toEqual([
      {
        id: "a1",
        name: "Claude in my-app, write the docs",
        folder,
        state: "done",
        note: "Docs are done.",
        canReceive: true,
      },
      {
        id: "a3",
        name: "Claude in my-app, fix the zap sound",
        folder,
        state: "waiting",
        note: "Needs your permission.",
        canReceive: true,
      },
    ]);

    registry.checkOut(undefined, { sessionId: "s2" });
    registry.checkOut("a1");
    expect(registry.list()).toEqual([]);
  });

  it("follows a session through /clear by its process", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: app, folder, harnessPid: 10, canReceive: true });
    registry.update({ sessionId: "s1", harnessPid: 10, state: "done" });
    expect(registry.update({ sessionId: "s2", harnessPid: 10, state: "working" })).toMatchObject(
      app,
    );
    registry.checkOut(undefined, { sessionId: "s2" });
    expect(registry.list()).toEqual([]);
  });

  it("matches a hook by folder when there is no process to go by", () => {
    const registry = createAgentRegistry();
    registry.checkIn({ agent: site, folder: "/work/website", canReceive: false });
    expect(registry.update({ folder: "/work/website", state: "working" })).toEqual(site);
    expect(registry.update({ folder: "/work/elsewhere", state: "working" })).toBeUndefined();
  });

  it("keeps a name the session or the user picked", () => {
    const registry = createAgentRegistry();
    expect(
      registry.checkIn({
        agent: app,
        folder,
        canReceive: true,
        name: "Zapper",
        role: "Fixes the zap",
      }),
    ).toEqual({ id: "a1", name: "Zapper" });
    registry.update({ folder, state: "working", task: "fix it" });
    // Later calls carry the old name; the registry keeps the new one.
    registry.spoke(app);
    expect(registry.list()[0]).toMatchObject({ name: "Zapper", role: "Fixes the zap" });

    expect(registry.rename("zapper", "Claude on the console")).toBe("Zapper");
    expect(registry.rename("nobody", "X")).toBeUndefined();
    expect(registry.tell("hi", "the console one")).toMatchObject({ id: "a1", delivered: true });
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

  it("drops a session that missed its heartbeat", () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, staleMs: 1000 });
    registry.checkIn({ agent: site, canReceive: false });
    clock = 900;
    registry.checkIn({ agent: site, canReceive: false });
    clock = 1800;
    expect(registry.list()).toHaveLength(1);
    clock = 3000;
    expect(registry.list()).toEqual([]);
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
    expect(agentName("Claude", "/Users/me/my-app")).toBe("Claude in my-app");
    expect(agentName("Claude", "/Users/me/.claude/scratch-2026-10-21-7946ef")).toBe("Claude");
  });
});
