import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// Varys knows the user's own Claude Code sessions from their hooks alone, and keeps a shelf of
// what ran in the last day, with no model call.

const brain: LiveBrain = () => ({ say: "Sure.", handOff: true });
const agent: AgentScript = async () => ({ ok: true, spoken: "Done." });
const hour = 3_600_000;
const minute = 60_000;

describe("session scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  it("two sessions report through their hooks, and the list, 'last 5 hours' and shelf follow", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    const game = s.sessionHooks("g1", "/Users/alex/code/my-game", 501);
    const api = s.sessionHooks("a1", "/Users/alex/code/api", 502);

    await game.starts();
    await game.prompts("Make the jump feel less floaty.");
    await s.wait(10 * minute);
    await api.starts();
    await api.prompts("Push the fix to GitHub.");
    await api.asksApproval("Claude needs your permission to use Bash");
    await s.wait(5 * minute);
    await game.stops("The jump is 20% snappier now. Try it.");

    const states = async (withinMs?: number) =>
      (await s.app.control.agents(withinMs)).map((session) => [
        session.name,
        session.state,
        session.note,
      ]);
    expect(await states()).toEqual([
      ["my-game", "waiting", "The jump is 20% snappier now."],
      ["api", "approval", "Claude needs your permission to use Bash"],
    ]);
    expect(s.lines.some((line) => line.includes("my-game finished: The jump is 20%"))).toBe(true);

    // The api session ends; hours later the game is the only one still open.
    await api.ends();
    await s.wait(4 * hour);
    await game.prompts("Now the double jump.");
    expect(await states()).toEqual([["my-game", "working", "Now the double jump."]]);
    expect((await states(5 * hour)).map(([name, state]) => [name, state])).toEqual([
      ["my-game", "working"],
      ["api", "ended"],
    ]);
    // Two hours on, the api session falls out of "the last 5 hours".
    await s.wait(2 * hour);
    expect((await states(5 * hour)).map(([name]) => name)).toEqual(["my-game"]);

    await s.app.shelf.flush();
    expect(
      s.app.shelf
        .entries()
        .filter((entry) => entry.kind === "session")
        .map((entry) => [entry.title, entry.state, entry.folder]),
    ).toEqual([
      ["api", "ended", "/Users/alex/code/api"],
      ["my-game", "working", "/Users/alex/code/my-game"],
    ]);
  });

  it("keeps a routine Varys runs on the shelf, while it runs and after", async () => {
    const s = await createSim({
      live: brain,
      agent,
      routines: { "walk-in": "---\non: person_entered\n---\nGreet the user.\n" },
    });
    sim = s;
    const tasks = () =>
      s.app.shelf
        .entries()
        .filter((entry) => entry.kind === "task")
        .map((entry) => [entry.title, entry.state, entry.note]);
    s.camera.personEntered();
    await s.wait(100);
    expect(tasks()).toEqual([["walk-in", "working", undefined]]);
    // In steps, so the run's file reads, which the fake clock doesn't wait for, finish between them.
    for (let step = 0; step < 60 && tasks()[0]?.[1] === "working"; step += 1) {
      await s.wait(500);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(tasks()).toEqual([["walk-in", "done", "Done."]]);
  });

  it("keeps what the user asked by voice on the shelf", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("what's on my calendar");
    await s.wait(10_000);
    expect(s.app.shelf.entries()).toMatchObject([
      { kind: "task", title: "what's on my calendar", state: "done", note: "Done." },
    ]);
  });
});
