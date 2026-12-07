import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// From a Mac test: Claude handed a PR check on to a chat in the project, then the user took a
// picture and asked for it to go to their sister. "Send it to Contact One", their answer to Varys's own
// chat asking "Which sister?", went to the PR chat, which knew of no picture. The answer goes
// back to the chat that asked, and that question isn't buried under another chat's news.

const brain: LiveBrain = () => ({ handOff: true });
const agent: AgentScript = async (task, { work }) => {
  await work(1500);
  if (/latest PR/i.test(task.request)) {
    return { ok: true, spoken: "I passed it to your chat in the game." };
  }
  if (/take this picture/i.test(task.request)) {
    return { ok: true, spoken: "Got it, it's in your Pictures." };
  }
  if (/my sister/i.test(task.request))
    return { ok: true, spoken: "Which sister, Contact One or Contact Two?" };
  if (/contact one/i.test(task.request)) return { ok: true, spoken: "Sent it to Contact One." };
  return { ok: true, spoken: "Okay." };
};

describe("answering the chat that asked", () => {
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

  it("sends 'send it to Contact One' to Varys's own chat that asked, not the project chat before", async () => {
    const s = await createSim({
      live: brain,
      agent,
      projects: [{ name: "game", folder }],
      visibleChats: true,
    });
    sim = s;
    await s.user.says("Hey Varys");
    await s.wait(1500);

    // Claude, in Varys's own chat, hands the PR check on to a chat in the project.
    await s.user.says("check the latest PR");
    await s.wait(1000);
    expect(s.tasks.map((task) => task.request)).toEqual(["check the latest PR"]);
    await s.handOff("game", "check the latest PR");
    await s.wait(6000);
    expect(s.chatsStarted.map((chat) => chat.folder)).toEqual([folder]);
    const id = s.chatsStarted[0]?.id ?? "";
    const pr = s.sessionHooks(`${id}-aaaa-bbbb-cccc-dddddddddddd`, folder, 502);
    await pr.starts();
    await pr.prompts("check the latest PR");

    // Two turns about something else, the last one ending on a question.
    await s.user.says("take this picture");
    await s.wait(6000);
    await s.user.says("send the picture to my sister");
    const askedAt = s.now();
    // The PR chat finishes while Claude works on the user's words: its news waits.
    await s.wait(500);
    await pr.stops("The latest PR fixes the camera. Want me to merge it?");
    await s.wait(12_000);
    const question = s.played.find((piece) => /Which sister/.test(piece.text));
    expect(question?.start).toBeLessThan(askedAt + 5000);
    // Nothing else is asked before the user answers.
    expect(s.heard().join("\n")).not.toContain("fixes the camera");

    await s.user.says("send it to Contact One");
    await s.wait(8000);
    const general = s.tasks.filter((task) => task.folder === undefined);
    expect(general.map((task) => task.request)).toContain("send it to Contact One");
    expect(pr.inbox).toEqual([]);
    expect(s.chatsStarted).toHaveLength(1);

    // Then the PR chat's news, after the answer to what the user asked.
    await s.wait(15_000);
    const sent = s.played.find((piece) => /Sent it to Contact One/.test(piece.text));
    const news = s.played.find((piece) => /fixes the camera/.test(piece.text));
    expect(sent).toBeDefined();
    expect(news?.start).toBeGreaterThan(sent?.end ?? Number.POSITIVE_INFINITY);
    expect(s.overlaps()).toEqual([]);
  });

  it("says the answer to what the user just asked before another chat's finish", async () => {
    const s = await createSim({
      live: brain,
      agent,
      projects: [{ name: "game", folder }],
      visibleChats: true,
    });
    sim = s;
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.handOff("game", "check the latest PR");
    await s.wait(3000);
    const id = s.chatsStarted[0]?.id ?? "";
    const pr = s.sessionHooks(`${id}-aaaa-bbbb-cccc-dddddddddddd`, folder, 502);
    await pr.starts();
    await pr.prompts("check the latest PR");

    await s.user.says("take this picture");
    const askedAt = s.now();
    await s.wait(500);
    await pr.stops("The latest PR fixes the camera.");
    await s.wait(15_000);
    const answer = s.played.find((piece) => /in your Pictures/.test(piece.text));
    const news = s.played.find((piece) => /fixes the camera/.test(piece.text));
    expect(answer?.start).toBeLessThan(askedAt + 5000);
    expect(news?.start).toBeGreaterThan(answer?.end ?? Number.POSITIVE_INFINITY);
    expect(s.overlaps()).toEqual([]);
  });
});
