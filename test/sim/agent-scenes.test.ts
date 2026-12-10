import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// Scenes with the agent answering the user itself: no GPT-Live in between, one voice.

const lyrics = ["baby don't stop now", "dancing through the night", "stop the music in my head"];

/** GPT-Live isn't used in these scenes; it would say this if it were. */
const unused: LiveBrain = () => ({ say: "GPT-Live should not be talking." });

const longAnswer =
  "You have two new LinkedIn messages. Sam asks whether you're free on Friday for a call about the launch. " +
  "Priya sent the deck she mentioned and wants your notes by Monday. Nothing else is waiting.";

const story = [
  "Here is what happened today.",
  "The build went green at noon.",
  "Sam merged the login fix after lunch.",
  "Two reviews are still waiting on you.",
  "That's everything for now.",
];

const agent: AgentScript = async (task, { work, write }) => {
  // Claude writes its answer a sentence at a time, as it streams it.
  if (/what happened/i.test(task.request)) {
    await work(2000);
    for (const sentence of story) {
      write(`${sentence} `);
      await work(1500);
    }
    return { ok: true, spoken: story.join(" ") };
  }
  if (task.kind === "routine") {
    await work(3000);
    return { ok: true, spoken: "You have two new emails." };
  }
  // As its prompt says, words not meant for Varys get nothing back.
  if (lyrics.some((line) => task.request.includes(line))) {
    await work(1500);
    return { ok: false, spoken: "" };
  }
  if (/linkedin/i.test(task.request)) {
    await work(6000);
    return { ok: true, spoken: longAnswer };
  }
  if (/weather/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "Twelve degrees and dry in Lisbon." };
  }
  await work(1000);
  return { ok: true, spoken: "Done." };
};

describe("conversations without the live voice", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: unused, agent, voice: "local", ...options });
    return sim;
  }

  async function wake(s: Sim): Promise<void> {
    await s.user.says("Hey Varys");
    await s.wait(500);
  }

  it("the agent gets the user's own words and its whole answer is said in one voice", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("check my LinkedIn messages please");
    // The answer takes about 10 s to say, after the agent's 6 s of work.
    await s.wait(18_000);

    expect(s.tasks.map((task) => task.request)).toEqual(["check my LinkedIn messages please"]);
    expect(s.live).toHaveLength(0);
    // Nothing between the user and the agent, so nothing is reworded or shortened. Without the
    // working sound, words say the work takes a while.
    expect(s.heard()).toEqual(["chime:", "tts: Working on it.", `tts: ${longAnswer}`]);
    expect(s.heard().every((line) => line === "chime:" || line.startsWith("tts: "))).toBe(true);
    expect(s.overlaps()).toEqual([]);
  });

  it("plays the heard sound as soon as the agent has the words, not seconds later", async () => {
    const s = await start({ statusSounds: true });
    await wake(s);
    await s.user.says("check my LinkedIn messages please");
    const saidAt = s.now();
    await s.wait(18_000);
    expect(s.heard()).toEqual(["chime:", "tone: heard", "tone: working", `tts: ${longAnswer}`]);
    const [heard] = s.played.filter((entry) => entry.source === "tone");
    // Well before the working sound, which waits 5 s: the user isn't left in silence.
    expect(heard?.start).toBeLessThan(saidAt + 3000);
    expect(s.overlaps()).toEqual([]);
  });

  it("the answer is said sentence by sentence while the agent is still writing it", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("tell me what happened today");
    const handedAt = s.now();
    await s.wait(20_000);

    const [task] = s.tasks;
    const offset = Date.now() - s.now();
    const finishedAt = (task?.endedAt ?? 0) - offset;
    const said = s.played.filter((entry) => entry.source === "tts");
    // The agent starts writing about 2.5 s after the hand-off; its first words follow at once.
    expect(said[0]?.start).toBeLessThan(handedAt + 2500 + 1000);
    expect(said[0]?.start).toBeLessThan(finishedAt);
    expect(said.map((entry) => entry.text)).toEqual(story);
    // One voice: never two sentences at once.
    expect(s.overlaps()).toEqual([]);
    expect(s.trace.some((line) => line.includes("the agent's first words"))).toBe(true);
  });

  it("stopping mid-answer is silent within 200 ms", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("tell me what happened today");
    // Two sentences in: the agent is still writing the rest.
    await s.wait(5000);
    expect(s.played.some((entry) => entry.source === "tts")).toBe(true);
    const stoppedAt = s.now();
    s.app.stopSpeaking("home");
    await s.wait(200);
    expect(s.played.every((entry) => entry.end <= stoppedAt + 200)).toBe(true);
    await s.wait(15_000);
    // What the agent wrote after the stop is never said.
    expect(s.played.every((entry) => entry.end <= stoppedAt + 200)).toBe(true);
    expect(s.lines.some((line) => line.includes("(stopped)"))).toBe(true);
  });

  it("a follow-up needs no wake word", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(5000);
    await s.user.says("and tomorrow");
    await s.wait(5000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather", "and tomorrow"]);
    expect(s.heard()).toEqual(["chime:", "tts: Twelve degrees and dry in Lisbon.", "tts: Done."]);
  });

  it("closes once nobody has spoken for the quiet time", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(5000);
    await s.wait(31_000);
    expect(s.lines.some((line) => line.includes("conversation ended (nobody spoke for 30s"))).toBe(
      true,
    );
  });

  it("once a conversation ends, the agent quietly keeps what it learned", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(5000);
    await s.wait(35_000);

    expect(s.remembered).toHaveLength(1);
    // A soft tone says Varys stopped listening.
    expect(s.heard()).toEqual([
      "chime:",
      "tts: Twelve degrees and dry in Lisbon.",
      "tone: closing",
    ]);
  });

  it("music isn't answered and closes the conversation within a minute and a half", async () => {
    const s = await start();
    await wake(s);
    const opened = s.now();
    await s.room.playsSong(Array.from({ length: 12 }, () => lyrics).flat());
    const ended = s.lines.find((line) => line.includes("conversation ended"));
    expect(ended).toContain("likely music, TV or other people");
    const endedAt = Number(ended?.match(/^\+([\d.]+)s/)?.[1]) * 1000;
    expect(endedAt - opened).toBeLessThan(100_000);
    expect(s.heard()).toEqual(["chime:", "tone: closing"]);
  });

  it("an agent's question during a conversation is answered to that agent, not as a task", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(5000);
    const asked = s.agentAsks("Claude in my-app", "Can I push the branch?");
    await s.wait(4000);
    await s.user.says("yes go ahead");
    await s.wait(3000);

    expect(asked.answer).toBe("yes go ahead");
    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather"]);
  });
});
