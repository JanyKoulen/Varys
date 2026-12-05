import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// One conversation path: the live voice hears the user and hands their words on, Claude decides
// where they go, and answers out loud in its own words.

/** The live voice tries to answer small talk itself, as GPT-Live may: Varys says only fillers. */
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

const agent: AgentScript = async (task, { work, write, signal, varys }) => {
  const project = /^start a task in the (\w+) (.+)$/i.exec(task.request);
  if (project !== null) {
    await varys.handOff(project[1] ?? "", project[2] ?? "");
    return { ok: true, spoken: `Okay, I started it in the ${project[1]}.` };
  }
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
    expect(s.tasks[0]?.prompt).toContain("What is going on, from Varys");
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

  it("says it heard and that the work takes a while with sounds, not words, when set to", async () => {
    const s = await start({
      statusSounds: true,
      agent: async (task, { work, write }) => {
        const quick = /gate/.test(task.request);
        await work(quick ? 1500 : 10_000);
        const words = quick ? "Gate 12." : "Your flight leaves at nine.";
        write(words);
        return { ok: true, spoken: words };
      },
    });
    await s.user.says("when does my flight leave");
    await s.wait(14_000);
    expect(s.heard()).toEqual([
      "chime:",
      "tone: heard",
      "tone: working",
      "tts: Your flight leaves at nine.",
    ]);
    // A quick answer needs no working sound.
    await s.user.says("and which gate");
    await s.wait(5000);
    expect(s.heard().slice(4)).toEqual(["tone: heard", "tts: Gate 12."]);
    expect(s.overlaps()).toEqual([]);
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
    expect(s.tasks[1]?.prompt).not.toContain("What is going on, from Varys");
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

  it("a chat the user types in while talking with Varys is heard when it answers", async () => {
    const s = await start();
    await s.user.says("write an email to my sister");
    await s.wait(5000);
    const site = s.sessionHooks("w1", "/Users/alex/code/website", 502);
    await site.prompts("what did we merge last night");
    await s.wait(15_000);
    await site.stops("Last night put 165 commits on main. Want the list?");
    // Said at the next pause: after the user's own question to Claude has had its answer.
    await s.wait(40_000);

    expect(s.heard()).toContain(
      "tts: website says: I'm done. Last night put 165 commits on main. Want the list?",
    );
  });

  it("a quick chat answer outside a conversation stays on its screen", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    const site = s.sessionHooks("w1", "/Users/alex/code/website", 502);
    await site.prompts("what did we merge last night");
    await s.wait(15_000);
    await site.stops("Last night put 165 commits on main.");
    await s.wait(8000);

    expect(s.heard().filter((line) => line.includes("165 commits"))).toEqual([]);
  });

  it("a chat's quick answer is said when its window is behind another, not when it is seen", async () => {
    let inFront = false;
    const s = await createSim({
      live: brain,
      agent,
      screen: () => ({ inFront, camera: "facing" }),
    });
    sim = s;
    const site = s.sessionHooks("w1", "/Users/alex/code/website", 502);
    await site.prompts("what did we merge last night");
    await s.wait(10_000);
    await site.stops("Last night put 165 commits on main.");
    await s.wait(8000);
    expect(s.heard()).toContain("tts: website says: I'm done. Last night put 165 commits on main.");

    inFront = true;
    await site.prompts("and the night before");
    await s.wait(90_000);
    await site.stops("Twelve PRs the night before.");
    await s.wait(8000);
    expect(s.heard().filter((line) => line.includes("Twelve PRs"))).toEqual([]);
  });

  it("'what's running?' and the time go to Claude, which is told what runs and when it is", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    await game.prompts("fix the jump");
    await s.user.says("what's running");
    await s.wait(5000);
    await s.user.says("what time is it");
    await s.wait(5000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's running", "what time is it"]);
    expect(s.tasks[0]?.prompt).toContain("game is working: fix the jump.");
    expect(s.tasks[1]?.prompt).toMatch(
      /It is \w+, \w+ \d+, \d{4} at \d+:\d\d\s[AP]M for the user\./,
    );
  });

  it("'start a task in the game' has Claude hand it to that project's folder", async () => {
    // A real folder: a project whose folder is gone isn't run.
    const folder = await mkdtemp(join(tmpdir(), "varys-game-"));
    try {
      const s = await start({ projects: [{ name: "game", folder }] });
      const game = s.sessionHooks("g1", folder, 501);
      await game.starts();
      await s.user.says("start a task in the game add a pause menu");
      await s.wait(10_000);

      expect(s.tasks.map((task) => [task.request, task.folder])).toEqual([
        ["start a task in the game add a pause menu", undefined],
        ["add a pause menu", folder],
      ]);
      // A new task, not words for the open session.
      expect(game.inbox).toEqual([]);
      expect(s.heard()).toContain("tts: Okay, I started it in the game.");
      expect(s.heard().join("\n")).toContain("I added a pause menu.");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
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
