import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// "Tell me more about it": a follow-up Claude hands on to a project with same_chat goes into the
// chat the user is looking at, so it shows up on their screen and its finish is said again.

const brain: LiveBrain = () => ({ say: "On it.", handOff: true });
/** Claude, in Varys's own chat, hands a request about the game on to it. */
const agent: AgentScript = async (task, { work, varys }) => {
  if (task.folder === undefined && /\bgame\b/.test(task.request)) {
    const request = task.request
      .replace(/^start a task in the game /i, "")
      .replace(/ to the game$/i, "");
    const note = await varys.handOff("game", request);
    return {
      ok: true,
      spoken: note.includes("Started a new chat")
        ? "Okay, I started a chat for it in game."
        : "Okay, it's with the game.",
    };
  }
  await work(2000);
  if (/pause menu/i.test(task.request)) return { ok: true, spoken: "I added a pause menu." };
  return { ok: true, spoken: "Varys's own chat answered." };
};
const minute = 60_000;

describe("handing a follow-up on to a project", () => {
  let sim: Sim | undefined;
  let folder: string;

  beforeEach(async () => {
    // A real folder: a project whose folder is gone isn't run.
    folder = await mkdtemp(join(tmpdir(), "varys-game-"));
  });
  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
    await rm(folder, { recursive: true, force: true });
  });

  const start = async () => {
    const s = await createSim({ live: brain, agent, projects: [{ name: "game", folder }] });
    sim = s;
    await s.user.says("Hey Varys");
    await s.wait(1500);
    return s;
  };

  it("goes into the chat the user has open there when it worked after Varys did", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", folder, 501);
    await game.starts();

    // Earlier, Varys ran a task of its own in the project for the user.
    await s.user.says("start a task in the game add a pause menu");
    await s.wait(8000);
    const inGame = () => s.tasks.filter((task) => task.folder === folder);
    expect(inGame()).toHaveLength(1);

    // Then the user reviewed the code in their own chat there, and it finished.
    await s.wait(10 * minute);
    await game.prompts("Is the code good?");
    await s.wait(2 * minute);
    await game.stops("Yes, it's good, with one test that fails.");
    await s.wait(10_000);

    // "Explain more about it": Claude hands it on with same_chat, twice.
    expect(await s.handOff("game", "Explain more about the code quality.", true)).toContain(
      "the chat the user has open in game: they can see it there",
    );
    expect(await s.handOff("game", "And which test fails?", true)).toContain(
      "they can see it there",
    );
    expect(game.inbox).toHaveLength(2);
    expect(game.inbox.join("\n")).toContain("Explain more about the code quality.");
    expect(game.inbox.join("\n")).toContain("And which test fails?");
    // No hidden chat of Varys's own was started for it.
    expect(inGame()).toHaveLength(1);

    // Its answer, when that chat finishes, is said.
    await game.prompts("Explain more about the code quality.");
    await s.wait(20_000);
    await game.stops("The flaky test is the camera one.");
    await s.wait(15_000);
    expect(s.heard().join("\n")).toContain("The flaky test is the camera one.");
  });

  it("says the outcome of a chat it started, known only by the short id Claude Code printed", async () => {
    const s = await createSim({
      live: brain,
      agent,
      projects: [{ name: "game", folder }],
      visibleChats: true,
    });
    sim = s;
    await s.user.says("Hey Varys");
    await s.wait(1500);
    const asked = s.now();
    await s.user.says("add a pause menu to the game");
    await s.wait(5000);

    // A chat the user can open, not a hidden task of Varys's own; the user hears where it went.
    expect(s.chatsStarted.map((chat) => chat.folder)).toEqual([folder]);
    expect(s.tasks.filter((task) => task.folder === folder)).toEqual([]);
    const told = s.played.find((piece) => /started a chat for it in game/i.test(piece.text));
    expect(told?.start).toBeLessThan(asked + 5000);

    // Its hooks report it by its whole id, and its outcome is said when it finishes.
    const id = s.chatsStarted[0]?.id ?? "";
    const chat = s.sessionHooks(`${id}-aaaa-bbbb-cccc-dddddddddddd`, folder, 502);
    await chat.starts();
    await chat.prompts("add a pause menu to the game");
    // A short turn: only a chat Varys is waiting on is said when it ends this soon.
    await s.wait(20_000);
    await chat.stops("I added a pause menu. It opens with escape.");
    await s.wait(15_000);
    expect(s.heard().join("\n")).toContain("I added a pause menu.");
  });

  it("goes on in Varys's own chat when that is newer, and says it isn't the user's open chat", async () => {
    const s = await start();
    const game = s.sessionHooks("g1", folder, 501);
    await game.starts();
    await game.prompts("Is the code good?");
    await s.wait(minute);
    await game.stops("Yes, it's good.");
    await s.wait(10 * minute);

    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("start a task in the game add a pause menu");
    await s.wait(8000);

    const note = await s.handOff("game", "Make it open with escape too.", true);
    expect(note).toContain("Varys's own background chat");
    expect(note).toContain("don't call it their session");
    expect(note).toMatch(/The user also has .+ open there/);
    await s.wait(8000);
    expect(game.inbox).toEqual([]);
    expect(s.tasks.filter((task) => task.folder === folder)).toHaveLength(2);
  });
});
