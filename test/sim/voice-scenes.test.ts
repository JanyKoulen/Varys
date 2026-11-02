import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// Only the user's voice: once Varys knows it, a TV as loud as the user, close to the
// microphone, doesn't reach Claude, open a conversation, or answer Claude's question. Varys
// learns the voice from "Hey Varys" and from speech that names it.

/** Hands everything on, as GPT-Live does with what sounds like a request. */
const brain: LiveBrain = (heard) => {
  if (/^(yes|no)$/i.test(heard)) return { handOff: true };
  return { say: "On it.", handOff: true };
};

const agent: AgentScript = async (task, { work }) => {
  await work(1500);
  if (/weather/i.test(task.request)) return { ok: true, spoken: "Twelve degrees and dry." };
  return { ok: true, spoken: "Done." };
};

const quiet = (s: Sim) => s.trace.filter((line) => line.includes("stayed quiet about"));

describe("your voice scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, quietSeconds: 180, ...options });
    return sim;
  }

  it("a TV as loud as the user doesn't reach Claude in a conversation", async () => {
    const s = await start({ yourVoice: "known", tvLevelDb: -18 });
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("what's the weather");
    await s.wait(6000);
    await s.wait(s.tv.says("Madam Chan what does it mean"));
    await s.wait(6000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather"]);
    expect(quiet(s)).toEqual([
      expect.stringContaining(
        `stayed quiet about "Madam Chan what does it mean": it wasn't your voice`,
      ),
    ]);
  });

  it("without knowing the user's voice, the same TV gets through by loudness", async () => {
    const s = await start({ tvLevelDb: -18 });
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.wait(s.tv.says("Madam Chan what does it mean"));
    await s.wait(6000);

    expect(s.tasks.map((task) => task.request)).toEqual(["Madam Chan what does it mean"]);
  });

  it("a loud TV asking a question outside a conversation is left alone", async () => {
    const s = await start({ yourVoice: "known", tvLevelDb: -18 });
    await s.wait(s.tv.says("what's the weather like tomorrow in the north"));
    await s.wait(4000);

    expect(s.live).toHaveLength(0);
    expect(s.heard()).toEqual([]);
  });

  it("the user's question with the TV on gets 'Was that for me?' once Varys knows their voice", async () => {
    const s = await start({ yourVoice: "known" });
    // The TV across the room fills the minute before.
    for (let i = 0; i < 10; i++) {
      await s.wait(s.tv.says("and now the news at nine with the latest from the north"));
      await s.wait(1000);
    }
    await s.user.says("what's the weather");
    await s.wait(3000);

    expect(s.heard()).toEqual(["tts: Was that for me?"]);
  });

  it("a request that names Varys reaches Claude even when the live voice is slow to connect", async () => {
    const s = await start({ yourVoice: "known", liveOptions: { connectMs: 5000 } });
    await s.user.says("Varys what's the weather");
    await s.wait(12_000);

    expect(s.tasks.map((task) => task.request)).toEqual(["Varys what's the weather"]);
    expect(s.heard()).toContain("tts: Twelve degrees and dry.");
  });

  it("learns the voice from 'Hey Varys', what follows it, and speech that names Varys", async () => {
    const s = await start({ yourVoice: "learning", tvLevelDb: -18 });
    await s.user.says("Hey Varys");
    await s.wait(1500);
    await s.user.says("what's the weather");
    await s.wait(8000);
    expect(s.learnedFrom).toEqual(["user", "user"]);

    await s.wait(200_000);
    await s.user.says("Varys turn on the lights");
    await s.wait(8000);
    expect(s.learnedFrom).toEqual(["user", "user", "user"]);

    // Now it knows the voice: the TV, as loud as the user, is left alone.
    await s.wait(200_000);
    await s.wait(s.tv.says("can you order a pizza"));
    await s.wait(4000);
    expect(s.heard()).not.toContain("tts: Was that for me?");
    expect(s.tasks.map((task) => task.request)).toEqual([
      "what's the weather",
      "Varys turn on the lights",
    ]);
  });
});
