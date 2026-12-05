import { afterEach, describe, expect, it } from "vitest";
import { renderView } from "../../src/cli/view/render.js";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// `varys` opens a live view in the terminal: what runs where, what Varys started, routines and
// step by step what Varys sends to agents and what comes back. It is drawn from what Varys
// already knows. There is no typing: the view is for watching, talking is how to reach Varys.

const brain: LiveBrain = () => ({ say: "Sure.", handOff: true });
// Claude passes "tell <chat> <words>" on with Varys's tell tool, as a real run would.
const agent: AgentScript = async (task, { varys }) => {
  const told = /^tell (\S+) (.+)$/i.exec(task.request);
  if (told !== null) return { ok: true, spoken: await varys.tell(told[2] ?? "", told[1] ?? "") };
  return {
    ok: true,
    spoken: task.request.includes("calendar") ? "Dentist at nine tomorrow." : "Done.",
  };
};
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
        selected: 0,
        pane: "flow",
        ownsVarys: false,
      },
      { columns, rows, now: Date.now(), level: "none", theme: "neon", home: "/Users/alex" },
    ).join("\n");

  /** The view's row for `name`, squeezed to single spaces, without the box. */
  const row = (text: string, name: string) =>
    text
      .split("\n")
      .find((line) => line.startsWith("│") && new RegExp(`^│\\s*(\\S+ )?${name} `).test(line))
      ?.split("│")[1]
      ?.replace(/\s+/g, " ")
      .trim();

  it("follows sessions, a task Varys started, routines and the flow", async () => {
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
    expect(text).toContain("AGENTS · 3");
    expect(text).toContain("NOW ▸ api needs you");
    // Varys's own conversation first, then the session that needs the user.
    const agents = text.split("\n").filter((line) => /◆ varys|my-game|~\/code\/api/.test(line));
    expect(agents[0]).toContain("◆ varys");
    expect(row(text, "api")).toBe("● api needs you ~/code/api Claude needs your permiss… 3m");
    expect(row(text, "my-game")).toMatch(
      /^\S my-game working ~\/code\/my-game Add a pause menu\. 3m$/,
    );
    expect(row(text, "good-night")).toBe("· good-night next 23:00 every day at 23:00");
    expect(row(text, "walk-in")).toBe("· walk-in when you come in");

    // Claude answers out loud, and the flow shows each step.
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("what's on my calendar");
    await s.wait(10_000);
    text = screen(s);
    // The task shows the folder it ran in: Varys's general folder.
    expect(row(text, "↳ what's on my calendar")).toMatch(
      /^↳ what's on my calendar done …\S* General Dentist at nine… now$/,
    );
    expect(s.heard()).toContain("tts: Dentist at nine tomorrow.");
    expect(text).toMatch(/you +─▶ varys +what's on my calendar/);
    // A long temporary folder, as on a Mac, is cut off: anywhere, as its length differs.
    expect(text).toMatch(
      /varys +─▶ general +started: what's on my calendar +· .*(Varys General · new chat|…)/,
    );
    expect(text).toMatch(/varys +─◉ says +Dentist at nine tomorrow\./);

    // The api session ends: it moves below the open ones.
    await api.ends();
    await s.wait(minute);
    text = screen(s);
    expect(row(text, "api")).toBe("○ api ended ~/code/api Claude needs your permiss… 1m");
    expect(text.indexOf("my-game")).toBeLessThan(text.indexOf("~/code/api"));
  });

  it("shows what Varys passed to a session, and its answer when it comes", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    const game = s.sessionHooks("g1", "/Users/alex/code/my-game", 501);
    await game.starts();
    await game.stops("Ready.");

    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("tell my-game the jump feels floaty");
    await s.wait(3000);
    expect(game.inbox).toEqual(["the jump feels floaty."]);
    await game.prompts("the jump feels floaty");
    await s.wait(20_000);
    await game.stops("Lowered the jump gravity. Try it now.");
    await s.wait(10_000);

    expect(s.heard()).toContain("tts: my-game says: Lowered the jump gravity. Try it now.");
    const text = screen(s);
    expect(text).toMatch(/you +─▶ varys +tell my-game the jump feels floaty/);
    // Where the words went: the open chat in the session's folder.
    expect(text).toMatch(
      /varys +─▶ my-game +“the jump feels floaty\.” +✓ sent +· ~\/code\/my-game · open chat/,
    );
    expect(text).toMatch(/my-game +─▶ varys +Lowered the jump gravity\. Try it now\./);
    expect(row(text, "my-game")).toMatch(
      /^● my-game your turn ~\/code\/my-game Lowered the jump gravity\. now$/,
    );
  });

  it("says for a moment that it heard the user and stayed quiet, with why but not the words", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    await s.wait(500);
    await s.user.says("I think the pasta is ready now");
    await s.wait(3000);
    let text = screen(s, 120, 40);
    expect(text).toContain(
      "NOW ▸ heard you, stayed quiet: it didn't sound like a question or a request · say “Hey Varys” to talk to it",
    );
    expect(text).not.toContain("pasta");
    await s.wait(8000);
    text = screen(s, 120, 40);
    expect(text).toContain("NOW ▸ ready · say “Hey Varys”");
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
    expect(screen(s)).toContain("LISTENING");
  });
});
