import { afterEach, describe, expect, it } from "vitest";
import { shareable } from "../../src/core/trace-file.js";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// `varys trace` is made to be pasted into a bug report: what Varys heard and ignored stays
// out of it. These scenes check that against the lines Varys really writes.

/** The live voice lets pass what isn't for it, and hands on the rest. */
const brain: LiveBrain = (heard) => {
  if (/tea|news anchor/i.test(heard)) return {};
  if (/^(yes|no)$/i.test(heard)) return { handOff: true };
  return { say: "On it.", handOff: true };
};

const agent: AgentScript = async (_task, { work }) => {
  await work(1500);
  return { ok: true, spoken: "Twelve degrees and dry." };
};

/** The trace as `varys trace` prints it. */
const printed = (s: Sim) => shareable(s.trace.join("\n")).text;

describe("trace scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, quietSeconds: 180, ...options });
    return sim;
  }

  it("leaves out what was said near Varys and ignored, and keeps the request", async () => {
    const s = await start();
    await s.user.says("I'm going to make some tea");
    await s.wait(3000);
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("I'm going to make some tea");
    await s.wait(6000);
    await s.wait(s.tv.says("this is your news anchor tonight"));
    await s.wait(6000);
    await s.user.says("what's the weather");
    await s.wait(6000);

    const raw = s.trace.join("\n");
    expect(raw).toContain("make some tea");
    expect(raw).toContain("news anchor");
    const shown = printed(s);
    expect(shown).not.toContain("make some tea");
    expect(shown).not.toContain("news anchor");
    expect(shown).toContain("what's the weather");
    expect(shown).toContain(`stayed quiet about "[6 words]" on Phone: it didn't sound like`);
  });

  it("leaves out a TV as loud as the user, wherever its words show", async () => {
    const s = await start({ yourVoice: "known", tvLevelDb: -18 });
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("what's the weather");
    await s.wait(6000);
    await s.wait(s.tv.says("Madam Chan what does it mean"));
    await s.wait(6000);

    expect(s.trace.filter((line) => line.includes("Madam Chan")).length).toBeGreaterThan(1);
    const shown = printed(s);
    expect(shown).not.toContain("Madam Chan");
    expect(shown).toContain(`stayed quiet about "[6 words]": it wasn't your voice`);
    expect(shown).toContain("what's the weather");
  });

  it("leaves out what the user said wasn't for Varys", async () => {
    const s = await start();
    await s.user.says("can you pass me the salt");
    await s.wait(3000);
    await s.user.says("no");
    await s.wait(8000);

    expect(s.trace.some((line) => line.includes("pass me the salt"))).toBe(true);
    const shown = printed(s);
    expect(shown).not.toContain("pass me the salt");
    expect(shown).toContain("the user said it wasn't for Varys");
  });

  it("keeps what the user said was for Varys", async () => {
    const s = await start();
    await s.user.says("what's the weather");
    await s.wait(3000);
    await s.user.says("yes");
    await s.wait(6000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather"]);
    expect(printed(s)).toContain(`heard "what's the weather" on Phone without the wake word`);
  });
});
