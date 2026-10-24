import { afterEach, describe, expect, it } from "vitest";
import { renderView } from "../../src/cli/view/render.js";
import { painter } from "../../src/cli/view/text.js";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// `varys` opens a live view in the terminal: what runs where, what Varys started, routines and
// the conversation. It is drawn from what Varys already knows, and typed words go where
// spoken ones would.

const brain: LiveBrain = () => ({ say: "Sure.", handOff: true });
const agent: AgentScript = async (task) => ({
  ok: true,
  spoken: task.request.includes("calendar") ? "Dentist at nine tomorrow." : "Done.",
});
const minute = 60_000;

describe("terminal view scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  const screen = (s: Sim, columns = 120, rows = 40) =>
    renderView(
      {
        connection: "connected",
        state: s.view.snapshot(),
        input: "",
        pane: "conversation",
        ownsVarys: false,
      },
      { columns, rows, now: Date.now(), paint: painter("none"), home: "/Users/alex" },
    ).join("\n");

  /** The view's row for `name`, squeezed to single spaces. */
  const row = (text: string, name: string) =>
    text
      .split("\n")
      .find((line) => line.includes(` ${name} `))
      ?.replace(/\s+/g, " ")
      .trim();

  it("follows sessions, a task Varys started, routines and the conversation", async () => {
    const s = await createSim({
      live: brain,
      agent,
      routines: {
        "walk-in": "---\non: person_entered\n---\nGreet the user.\n",
        "good-night": '---\non: schedule\nat: "23:00"\n---\nSay good night.\n',
      },
    });
    sim = s;
    const game = s.sessionHooks("g1", "/Users/alex/code/my-game", 501);
    const api = s.sessionHooks("a1", "/Users/alex/code/api", 502);

    await game.starts();
    await game.prompts("Add a pause menu.");
    await api.starts();
    await api.prompts("Push the fix.");
    await api.asksApproval("Claude needs your permission to use Bash");
    await s.wait(3 * minute);

    let text = screen(s);
    expect(text).toContain("LIVE NOW · 2");
    // The session that needs the user comes first, marked with a bar.
    const live = text.split("\n").filter((line) => /my-game|api/.test(line));
    expect(live[0]?.startsWith("▌ ● api")).toBe(true);
    expect(row(text, "api")).toBe(
      "▌ ● api ~/code/api needs you Claude needs your permission to use Bash 3m",
    );
    expect(row(text, "my-game")).toBe("● my-game ~/code/my-game working Add a pause menu. 3m");
    expect(row(text, "good-night")).toBe("good-night every day at 23:00 next 23:00");
    expect(row(text, "walk-in")).toBe("walk-in when you come in");
    expect(text).not.toContain("STARTED BY VARYS");

    // Typed instead of said: Claude answers out loud, and the task joins the view.
    await s.types("what's on my calendar");
    await s.wait(10_000);
    text = screen(s);
    expect(text).toContain("STARTED BY VARYS");
    expect(row(text, "what's on my cale…")).toMatch(
      /^○ what's on my cale… \S+ done Dentist at nine tomorrow\. now$/,
    );
    expect(s.heard()).toContain("tts: Dentist at nine tomorrow.");
    expect(text).toMatch(/you +what's on my calendar\n +varys +Dentist at nine tomorrow\./);

    // The api session ends: it moves to "earlier today".
    await api.ends();
    await s.wait(minute);
    text = screen(s);
    expect(text).toContain("LIVE NOW\n");
    expect(text).toContain("EARLIER TODAY");
    expect(row(text, "api")).toBe(
      "○ api ~/code/api ended Claude needs your permission to use Bash 1m",
    );
  });

  it("passes typed words to a session, and shows its answer when it comes", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    const game = s.sessionHooks("g1", "/Users/alex/code/my-game", 501);
    await game.starts();
    await game.stops("Ready.");

    await s.types("tell my-game the jump feels floaty");
    await s.wait(1000);
    expect(game.inbox).toEqual(["the jump feels floaty."]);
    await game.prompts("the jump feels floaty");
    await s.wait(20_000);
    await game.stops("Lowered the jump gravity. Try it now.");
    await s.wait(10_000);

    expect(s.heard().at(-1)).toBe("tts: my-game says: Lowered the jump gravity. Try it now.");
    const text = screen(s);
    expect(text).toMatch(/you +tell my-game the jump feels floaty\n +varys +\S.*\n/);
    expect(text).toMatch(/my-game +Lowered the jump gravity\. Try it now\./);
    expect(row(text, "my-game")).toBe(
      "● my-game ~/code/my-game your turn Lowered the jump gravity. now",
    );
  });

  it("shows the microphone's level and that a conversation is open", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    await s.wait(500);
    expect(s.view.snapshot().voice).toBe("ready");
    expect(s.view.snapshot().devices).toEqual({
      microphone: "Phone",
      camera: "Phone",
      speaker: "Phone",
    });

    await s.user.says("Hey Varys");
    // Once the chime has played.
    await s.wait(600);
    const state = s.view.snapshot();
    expect(state.voice).toBe("listening");
    expect(Math.max(...state.levels)).toBeGreaterThan(0.2);
    expect(screen(s)).toContain("● listening");
  });
});
