import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTape } from "../../src/recording/tape.js";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { describeReport, replay } from "./replay.js";
import { createSim, type Sim } from "./sim.js";

// A scene recorded on a tape as `varys start` records one, then played back from it: the tape
// holds enough for the replay to come out as the scene did.

/** Lets the TV and requests about the build pass without a word, as GPT-Live did. */
const brain: LiveBrain = (heard) => {
  if (/council|build/i.test(heard)) return {};
  return { say: "On it.", handOff: true };
};

const agent: AgentScript = async (task, { work, write }) => {
  await work(1500);
  const spoken = /build/i.test(task.request) ? "The build is green." : "Playing some jazz now.";
  write(spoken);
  await work(300);
  return { ok: true, spoken };
};

describe("tapes", () => {
  let dir = "";
  let sim: Sim | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-tapes-"));
  });

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it("a recorded conversation plays back as it went", async () => {
    const s = await createSim({ live: brain, agent, quietSeconds: 180, tapeDir: dir });
    sim = s;
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.wait(s.tv.says("the council is going to lose the vote again"));
    await s.wait(5000);
    await s.user.says("play some jazz");
    await s.wait(8000);
    await s.user.says("Varys check the build");
    await s.wait(10_000);
    const asked = s.tasks.map((task) => task.request);
    await s.stop();
    sim = undefined;

    const [name] = await readdir(dir);
    const text = await readFile(join(dir, name ?? ""), "utf8");
    const recorded = parseTape(text);
    // Never the audio, and never the instructions, which carry the user's profile.
    expect(text).not.toMatch(/"audio":"|"delta":"[A-Za-z0-9+/]{40,}|instructions/);
    expect(recorded.skipped).toEqual([]);
    const kinds = new Set(recorded.entries.map((entry) => entry.kind));
    expect([...kinds].sort()).toEqual(["answer", "live", "routed", "speech", "wake"]);
    expect(asked).toEqual(["play some jazz", "Varys check the build"]);

    const played = await replay(recorded);
    sim = played.sim;
    const why = describeReport(played.report).join("\n");
    expect(
      played.report.requests.map((request) => request.words),
      why,
    ).toEqual(asked);
    expect(played.report.leaks, why).toEqual([]);
    expect(played.report.said.map((entry) => entry.text).join(" "), why).toContain(
      "Playing some jazz now.",
    );
  });
});
