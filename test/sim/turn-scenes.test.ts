import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handOffQuietMs } from "../../src/conversation/turn-rules.js";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";
import { speechMs } from "./sounds.js";

// Who deals with what the user said, and when: Varys hands words on itself as soon as it has
// them and the user is done, instead of waiting on a live voice that stays silent.

/** The live voice lets requests about the build pass, now or until it is late, as GPT-Live did. */
const brain: LiveBrain = (heard) => {
  // A pause to think, mistaken for the end of the request.
  if (/^can you check the$/i.test(heard)) return { say: "Checking that." };
  if (/build/i.test(heard) && /late/i.test(heard)) return { handOff: true, handOffAfterMs: 4000 };
  if (/build|tests|clap|republicans|^(hmm|um)\b/i.test(heard)) return {};
  if (/^(hi|hello)|how are you/i.test(heard)) return { say: "Hi Alex, all good here." };
  return { say: "On it.", handOff: true };
};

const agent: AgentScript = async (task, { work }) => {
  if (/^could you$/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "Sure, what should I do?" };
  }
  if (/clipboard/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "It's on your clipboard." };
  }
  if (/deploy/i.test(task.request)) {
    await work(8000);
    return { ok: true, spoken: "Deployed, and the tests ran too." };
  }
  await work(1500);
  if (/clap/i.test(task.request)) return { ok: true, spoken: "Listening for a clap." };
  if (/build/i.test(task.request)) return { ok: true, spoken: "The build is green." };
  return { ok: true, spoken: "Done." };
};

describe("turn scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, quietSeconds: 180, ...options });
    return sim;
  }

  async function wake(s: Sim) {
    await s.user.says("Hey Varys");
    await s.wait(1500);
  }

  it("words said to Varys by name go to Claude at once, though they aren't on any list", async () => {
    const s = await start();
    await s.user.says("Varys try to listen for a clap then");
    const stoppedAt = Date.now();
    await s.wait(6000);

    // Varys heard them already: the live voice never hears them again, and nothing waits on it.
    expect(s.live[0]?.heard).toEqual([]);
    expect(s.tasks.map((task) => task.request)).toEqual(["Varys try to listen for a clap then"]);
    expect((s.tasks[0]?.startedAt ?? Number.POSITIVE_INFINITY) - stoppedAt).toBeLessThan(1500);
    // It isn't clearly a request, so Varys promises nothing and leaves the answer to Claude.
    expect(s.heard()).toEqual(["tts: Listening for a clap."]);
  });

  it("a request the live voice lets pass goes to Claude about a second after the user stops", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("Varys check the build");
    const stoppedAt = Date.now();
    await s.wait(8000);

    expect(s.tasks.map((task) => task.request)).toEqual(["Varys check the build"]);
    // Before, Varys gave the live voice five seconds after the words came in.
    expect((s.tasks[0]?.startedAt ?? Number.POSITIVE_INFINITY) - stoppedAt).toBeLessThan(3500);
    expect(s.heard()).toContain("tts: The build is green.");
  });

  it("a request the live voice hands on goes to Claude once the user has been quiet a second", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("play some jazz");
    const stoppedAt = Date.now();
    await s.wait(6000);

    expect(s.tasks.map((task) => task.request)).toEqual(["play some jazz"]);
    // The live voice hands it on half a second after the user stops. Nothing more is waited
    // for than the microphone hearing them stay quiet, so a breath doesn't end the request.
    const handedAfter = (s.tasks[0]?.startedAt ?? Number.POSITIVE_INFINITY) - stoppedAt;
    expect(handedAfter).toBeLessThanOrEqual(handOffQuietMs + 200);
  });

  it("the live voice handing it on late, after Varys did, doesn't start it again", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("Varys check the build it is late");
    await s.wait(10_000);

    expect(s.tasks).toHaveLength(1);
    expect(s.lines.some((line) => line.includes("the live voice handed on nothing new"))).toBe(
      true,
    );
    expect(s.heard().filter((line) => line === "tts: The build is green.")).toHaveLength(1);
  });

  it("an answer the user went on past before it was said is let go, and Claude is told", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("could you");
    // The turn ends and Claude answers at once, but the user goes on before it is said.
    await s.wait(handOffQuietMs + 800);
    expect(s.tasks.map((task) => task.request)).toEqual(["could you"]);
    await s.user.says("put the text about permissions on my clipboard");
    await s.wait(10_000);

    expect(s.tasks.map((task) => task.request)).toEqual([
      "could you",
      "put the text about permissions on my clipboard",
    ]);
    // "Sure, what should I do?" said after the user said it would answer what is gone.
    expect(s.heard()).not.toContain("tts: Sure, what should I do?");
    expect(s.heard()).toContain("tts: It's on your clipboard.");
    expect(
      s.trace.some((line) =>
        line.includes(`didn't say the agent's earlier answer "Sure, what should I do?"`),
      ),
    ).toBe(true);
    // The chat thinks the user heard it: the next request says they didn't.
    expect(s.tasks[1]?.prompt).toContain(`Varys didn't say the answer "Sure, what should I do?"`);
  });

  it("an answer already being said when the user goes on is not let go", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("could you");
    await s.wait(6000);
    expect(s.heard()).toContain("tts: Sure, what should I do?");
    await s.user.says("put the text about permissions on my clipboard");
    await s.wait(10_000);

    expect(s.heard()).toContain("tts: It's on your clipboard.");
    expect(s.trace.some((line) => line.includes("didn't say the agent's earlier answer"))).toBe(
      false,
    );
  });

  it("waits while the user goes on after a pause, and takes the whole thing", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("Varys check the build");
    await s.wait(1700);
    await s.user.says("and the unit tests in the sim folder too");
    await s.wait(10_000);

    expect(s.tasks.map((task) => task.request)).toEqual([
      "Varys check the build and the unit tests in the sim folder too",
    ]);
  });

  it("waits for the rest when the user sounds like more is coming, though the live voice handed it on", async () => {
    // The turn model hears "tell me about the" trail off, and "weather tomorrow" end.
    const heard: number[] = [];
    const s = await start({
      turnModel: {
        finished: async (audio) => {
          heard.push(audio.length);
          return heard.length === 1 ? 0.1 : 0.9;
        },
      },
    });
    await wake(s);
    await s.user.says("tell me about the");
    await s.wait(2200);
    await s.user.says("weather tomorrow");
    await s.wait(10_000);

    expect(s.tasks.map((task) => task.request)).toEqual(["tell me about the weather tomorrow"]);
    expect(s.trace.some((line) => line.includes("sounds like more is coming (10%"))).toBe(true);
  });

  it("what Varys stayed quiet about doesn't come back at the front of the next request", async () => {
    const s = await start();
    await wake(s);
    // The TV across the room: the live voice lets it pass, and Varys stays quiet about it.
    await s.wait(s.tv.says("the Republicans are going to lose the vote"));
    await s.wait(5000);
    await s.user.says("play some jazz");
    await s.wait(6000);

    expect(s.trace.some((line) => line.includes('stayed quiet about "the Republicans'))).toBe(true);
    expect(s.tasks.map((task) => task.request)).toEqual(["play some jazz"]);
  });

  it("in a conversation, a request off any word list goes to Claude without 'Was that for me?'", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("try to listen for a clap then");
    await s.wait(8000);

    expect(s.tasks.map((task) => task.request)).toEqual(["try to listen for a clap then"]);
    expect(s.heard()).not.toContain("tts: Was that for me?");
    expect(s.heard()).toContain("tts: Listening for a clap.");
  });

  it("what the user adds while Claude works joins the request, without 'Was that for me?'", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("deploy the site");
    await s.wait(3000);
    await s.user.says("and run the tests too");
    await s.wait(12_000);

    expect(s.heard()).not.toContain("tts: Was that for me?");
    expect(s.tasks.map((task) => [task.request, task.added])).toEqual([
      ["deploy the site", ["and run the tests too"]],
    ]);
    expect(s.heard()).toContain("tts: Deployed, and the tests ran too.");
  });

  it("a sound with nothing in it to act on is let go", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("hmm");
    await s.wait(6000);

    expect(s.tasks).toEqual([]);
    expect(s.trace.some((line) => line.includes("there was nothing in it to act on"))).toBe(true);
  });

  it("a filler the live voice says in a pause mid-thought isn't said over the user", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("can you check the");
    await s.wait(800);
    await s.user.says("deployment logs please");
    await s.wait(8000);

    expect(s.heard()).not.toContain("tts: Checking that.");
    expect(s.trace.some((line) => line.includes(`dropped the live voice's "Checking that."`))).toBe(
      true,
    );
    expect(s.tasks).toHaveLength(1);
  });

  it("small talk said to Varys by name goes to Claude, which gives every answer", async () => {
    const s = await start();
    await s.user.says("Varys how are you");
    await s.wait(speechMs("Varys how are you") + 6000);

    expect(s.live[0]?.heard).toEqual([]);
    expect(s.tasks.map((task) => task.request)).toEqual(["Varys how are you"]);
    // The live voice's own "Hi Alex, all good here." isn't said: the answer is Claude's.
    expect(s.heard().join("\n")).not.toContain("all good here");
  });
});

describe("words said while a project's task runs", () => {
  let sim: Sim | undefined;
  let folder: string;

  /** The game's task takes a while, so the user says more while it runs. */
  const projectAgent: AgentScript = async (task, { work, signal, varys }) => {
    // Claude, in Varys's own chat, hands the game's work on to it: what carries it on too.
    if (task.folder === undefined && /game project|make it faster/i.test(task.request)) {
      const request = task.request.replace(/^in the game project /i, "");
      await varys.handOff("game", request, /faster/.test(request));
      return { ok: true, spoken: "Okay, the game is on it." };
    }
    if (/jump bug/i.test(task.request)) {
      for (let waited = 0; waited < 40_000 && signal?.aborted !== true; waited += 500) {
        await work(500);
      }
      return { ok: true, spoken: "The jump bug is fixed." };
    }
    await work(1500);
    if (/weather/i.test(task.request)) return { ok: true, spoken: "Twelve degrees in Lisbon." };
    return { ok: true, spoken: "Done." };
  };

  beforeEach(async () => {
    // A real folder: a project whose folder is gone isn't run.
    folder = await mkdtemp(join(tmpdir(), "varys-game-"));
  });
  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
    await rm(folder, { recursive: true, force: true });
  });

  async function startTask(): Promise<Sim> {
    const live: LiveBrain = () => ({ say: "On it.", handOff: true });
    sim = await createSim({ live, agent: projectAgent, projects: [{ name: "game", folder }] });
    await sim.user.says("Hey Varys");
    await sim.wait(1500);
    await sim.user.says("in the game project fix the jump bug please");
    await sim.wait(10_000);
    return sim;
  }

  it("a follow-up Claude hands on to the project joins the project's task", async () => {
    const s = await startTask();
    await s.user.says("and make it faster");
    await s.wait(6000);

    const game = s.tasks.find((task) => task.folder === folder);
    expect(game?.added).toEqual(["and make it faster"]);
  });

  it("a question about something else gets an answer of its own, not added to the project's task", async () => {
    const s = await startTask();
    await s.user.says("what's the weather in Lisbon tomorrow");
    await s.wait(15_000);

    const game = s.tasks.find((task) => task.folder === folder);
    expect(game?.added).toEqual([]);
    expect(s.heard()).toContain("tts: Twelve degrees in Lisbon.");
  });
});
