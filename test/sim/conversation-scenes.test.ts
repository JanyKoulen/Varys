import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// One conversation path: the live voice replies at once and hands the user's words on, Varys
// decides where they go, and Claude answers out loud in its own words.

/** The live voice answers small talk itself, as it may, and hands everything else on. */
const brain: LiveBrain = (heard) => {
  if (/^(hi|hello|how are you|thanks)/i.test(heard)) return { say: "Hi Alex, all good here." };
  return { say: "On it.", handOff: true };
};

const goodNight = `---
on: user_said
phrases: [good night]
---
Wish the user good night.
`;

const agent: AgentScript = async (task, { work, write, signal }) => {
  if (task.kind === "routine") {
    await work(1000);
    return { ok: true, spoken: "Good night, Alex." };
  }
  if (/email to my sister/i.test(task.request)) {
    await work(2000);
    write("I wrote the email to Sam. ");
    await work(1500);
    return { ok: true, spoken: "I wrote the email to Sam. Should I send it?" };
  }
  if (/shorter/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "Done, it's two lines now." };
  }
  if (/how are you/i.test(task.request)) {
    await work(1000);
    return { ok: true, spoken: "All good, Alex." };
  }
  if (/pause menu/i.test(task.request)) {
    await work(2000);
    return { ok: true, spoken: "I added a pause menu." };
  }
  if (/pull request/i.test(task.request)) {
    write("Opening the pull request now. ");
    await work(20_000);
    if (signal?.aborted === true) return { ok: false, spoken: "", error: "cancelled" };
    return { ok: true, spoken: "I opened the pull request." };
  }
  await work(1000);
  return { ok: true, spoken: "Done." };
};

describe("conversation scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, ...options });
    await sim.user.says("Hey Varys");
    await sim.wait(1500);
    return sim;
  }

  it("a request the live voice only promised to do still reaches Claude, once", async () => {
    const promising: LiveBrain = (heard) =>
      /last christmas/i.test(heard) ? { say: "Okay, getting that on." } : brain(heard);
    const s = await start({ live: promising });
    await s.user.says("play Last Christmas on Spotify");
    await s.wait(8000);
    expect(s.tasks.map((task) => task.request)).toEqual(["play Last Christmas on Spotify"]);
    expect(s.heard()).toEqual(["chime:", "tts: Okay, getting that on.", "tts: Done."]);
    expect(s.overlaps()).toEqual([]);
  });

  it("small talk is answered by Claude too, in Varys's one voice, not by the live voice", async () => {
    const s = await start();
    await s.user.says("hi Varys how are you");
    await s.wait(5000);

    expect(s.tasks.map((task) => task.request)).toEqual(["hi Varys how are you"]);
    expect(s.heard()).toEqual(["chime:", "tts: All good, Alex."]);
  });

  it("'write an email to my sister' starts Claude, whose own words are said as it writes", async () => {
    const s = await start();
    await s.user.says("write an email to my sister");
    await s.wait(10_000);

    expect(s.tasks.map((task) => [task.request, task.folder])).toEqual([
      ["write an email to my sister", undefined],
    ]);
    // The new task gets what is going on in the place as background.
    expect(s.tasks[0]?.prompt).toContain("What is going on in this place");
    expect(s.heard()).toEqual([
      "chime:",
      "tts: On it.",
      "tts: I wrote the email to Sam. Should I send it?",
    ]);
    expect(s.live[0]?.said).toEqual(["On it."]);
    expect(s.overlaps()).toEqual([]);
    // On the shelf, as a task Varys started.
    expect(s.app.shelf.entries().filter((entry) => entry.kind === "task")).toEqual([
      expect.objectContaining({ title: "write an email to my sister", state: "done" }),
    ]);
  });

  it("a follow-up goes into the same task, which keeps its context", async () => {
    const s = await start();
    await s.user.says("write an email to my sister");
    await s.wait(10_000);
    await s.user.says("make it shorter");
    await s.wait(6000);

    expect(s.tasks.map((task) => [task.request, task.via])).toEqual([
      ["write an email to my sister", "session"],
      ["make it shorter", "session"],
    ]);
    // A follow-up continues the session: the profile and background aren't sent again.
    expect(s.tasks[1]?.prompt).not.toContain("What is going on in this place");
    expect(s.heard()).toContain("tts: Done, it's two lines now.");
    // The live voice isn't told what Claude said, so it never says it again.
    expect(s.live[0]?.notes).toEqual([]);
    expect(s.live[0]?.said).toEqual(["On it.", "On it."]);
    expect(s.heard().filter((line) => line.includes("two lines"))).toEqual([
      "tts: Done, it's two lines now.",
    ]);
  });

  it("a session the user opens mid-conversation is in the next follow-up, once", async () => {
    const s = await start();
    await s.user.says("write an email to my sister");
    await s.wait(10_000);
    const site = s.sessionHooks("w1", "/Users/alex/code/website", 502);
    await site.prompts("redo the landing page");
    await s.user.says("make it shorter");
    await s.wait(6000);
    await s.user.says("and add a greeting");
    await s.wait(6000);

    expect(s.tasks.map((task) => task.via)).toEqual(["session", "session", "session"]);
    expect(s.tasks[1]?.prompt).toContain(
      "The user's open agent sessions now: website is working: redo the landing page.",
    );
    expect(s.tasks[1]?.prompt).toContain("varys tell tool");
    // Nothing changed since: not sent again.
    expect(s.tasks[2]?.prompt).not.toContain("open agent sessions");
  });

  it("'what's running?' is answered from the shelf, without Claude", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    await game.prompts("fix the jump");
    await s.user.says("what's running");
    await s.wait(5000);

    expect(s.tasks).toEqual([]);
    expect(s.heard().join("\n")).toMatch(/tts: game is working, \d+ seconds? in\./);
  });

  it("'what's running?' names sessions in Varys's folders by their work, and skips idle ones", async () => {
    const s = await start();
    const zap = s.sessionHooks("v1", "/Users/alex/Varys", 501);
    await zap.prompts("Can you fix the zap sound when Varys starts?");
    const trace = s.sessionHooks("v2", "/Users/alex/Varys", 502);
    await trace.prompts("Look at the trace from today");
    await trace.stops("The trace shows two slow requests.");
    await s.sessionHooks("v3", "/Users/alex/.varys", 503).starts();
    await s.wait(1000);
    await s.user.says("what's running?");
    await s.wait(5000);

    expect(s.tasks).toEqual([]);
    expect(s.heard().join("\n")).toMatch(
      /tts: Claude, fix the zap sound, is working, \d+ seconds in\./,
    );
    expect(s.heard().join("\n")).not.toMatch(/Varys is|\.varys|idle|look at the trace/i);
  });

  it("'start a task in the game' starts Claude in that project's folder", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    await game.starts();
    await s.user.says("start a task in the game add a pause menu");
    await s.wait(8000);

    expect(s.tasks.map((task) => [task.request, task.folder])).toEqual([
      ["add a pause menu", "/Users/alex/code/game"],
    ]);
    // A new task, not words for the open session.
    expect(game.inbox).toEqual([]);
    expect(s.heard()).toContain("tts: I added a pause menu.");
  });

  it("asks which project when two folders fit, and starts the task in the one picked", async () => {
    const s = await start();
    await s.sessionHooks("g1", "/Users/alex/code/game", 501).starts();
    await s.sessionHooks("g2", "/Users/alex/old/game", 502).starts();
    await s.user.says("start a task in the game add a pause menu");
    await s.wait(4000);
    expect(s.heard()).toContain("tts: There are 2: game in code, or game in old. Which one?");
    expect(s.tasks).toEqual([]);

    await s.user.says("the one in code");
    await s.wait(6000);
    expect(s.tasks.map((task) => task.folder)).toEqual(["/Users/alex/code/game"]);
  });

  it("'stop' stops Claude's task and what it is saying", async () => {
    const s = await start({ echo: false });
    await s.user.says("open a pull request for the fix");
    await s.wait(6000);
    await s.user.says("stop");
    await s.wait(4000);
    expect(s.heard()).toContain("tts: Okay, I stopped.");

    // Once Claude's run has wound down, it was called off and nothing more was said.
    await s.wait(15_000);
    expect(s.tasks[0]?.cancelled).toBe(true);
    expect(s.heard().join("\n")).not.toContain("I opened the pull request");
  });

  it("a phrase routine runs for what the user says, without a task", async () => {
    const s = await start({ routines: { "good-night": goodNight } });
    await s.user.says("good night");
    await s.waitWhileReading(8000, () => !s.tasks.some((task) => task.kind === "routine"));

    expect(s.tasks.map((task) => task.kind)).toEqual(["routine"]);
    expect(s.heard().join("\n")).toContain("Good night, Alex.");
  });
});
