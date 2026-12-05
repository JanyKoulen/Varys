import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// The user's words reach a running Claude Code session, terminal or desktop app, through the
// session's own inbox, and its answer, the last message of its turn, is said out loud.

const brain: LiveBrain = () => ({ say: "Sure.", handOff: true });

/** Claude passes "tell …" on with Varys's tell tool, and says how it went. */
const agent: AgentScript = async (task, { varys }) => {
  const told = /^tell (?:the )?(\w+) (?:to )?(.+)$/i.exec(task.request);
  if (told === null) return { ok: true, spoken: "Done." };
  const result = await varys.tell(told[2] ?? "", told[1] ?? "");
  return { ok: true, spoken: result.startsWith("Told ") ? `Okay, told ${told[1]}.` : result };
};

describe("delivery scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(): Promise<Sim> {
    sim = await createSim({ live: brain, agent });
    await sim.user.says("Hey Varys");
    await sim.wait(1500);
    return sim;
  }

  it("'tell the game…' puts the words into that session, and its answer is said", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    const api = s.sessionHooks("a1", "/Users/alex/code/api", 502);
    await game.starts();
    await api.starts();

    await s.user.says("tell the game the jump feels floaty");
    await s.wait(3000);
    expect(game.inbox).toEqual(["the jump feels floaty."]);
    expect(api.inbox).toEqual([]);
    expect(s.heard()).toContain("tts: Okay, told game.");

    // The session works on it, and its last message is the answer.
    await game.prompts("the jump feels floaty");
    await game.stops("I lowered the jump gravity by **20%**. Try it now.");
    await s.wait(5000);
    expect(s.heard()).toContain("tts: game says: I lowered the jump gravity by 20%. Try it now.");

    // A turn the user didn't ask for isn't read out.
    await api.stops("Refactored the client.");
    await s.wait(3000);
    expect(s.heard().join("\n")).not.toContain("Refactored the client");
    expect(s.overlaps()).toEqual([]);
  });

  it("asks which one when two sessions have the same name, and never guesses", async () => {
    const s = await start();
    const first = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    const second = s.sessionHooks("g2", "/Users/alex/code/game", 502);
    await first.prompts("fix the jump");
    await second.starts();

    await s.user.says("tell the game the jump feels floaty");
    // Long enough for the question to be said in full.
    await s.wait(12_000);
    expect(first.inbox).toEqual([]);
    expect(second.inbox).toEqual([]);
    // Claude hears which ones fit, to ask the user.
    expect(s.heard().join("\n")).toContain(
      "Several sessions fit: game is working: fix the jump; game is idle.",
    );
  });

  it("says when a session has closed, or is too old to take messages", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    const old = s.sessionHooks("o1", "/Users/alex/code/legacy", 502, { inbox: false });
    await game.starts();
    await old.starts();
    game.crashes();

    await s.user.says("tell the game to stop");
    await s.wait(3000);
    expect(s.heard().join("\n")).toContain("game isn't open any more");

    await s.user.says("tell legacy to stop");
    await s.wait(3000);
    expect(s.heard().join("\n")).toContain("needs Claude Code 2.1.224 or later");
  });
});
