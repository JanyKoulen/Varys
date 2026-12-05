import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// Talking to several agents through one voice: Claude passes what the user says to an agent on
// with Varys's tell tool, and what agents say comes back in turn, with their names, when it
// suits the user.

/** GPT-Live hands off requests and anything meant for an agent, and answers the rest briefly. */
const brain: LiveBrain = (heard) => {
  if (/^(thanks|great)/i.test(heard)) return { say: "Okay." };
  return { say: "Sure.", handOff: true };
};

/** Claude, as it decides from the user's words and its background: it reads names well. */
const agent: AgentScript = async (task, { work, varys }) => {
  const told = /^tell the (\w+) to (.+)$/i.exec(task.request);
  if (told !== null) {
    await varys.tell(told[2] ?? "", told[1] ?? "");
    return { ok: true, spoken: `Okay, told the ${told[1]}.` };
  }
  const talk = /^let me talk to the (\w+)$/i.exec(task.request);
  if (talk !== null) {
    await varys.tell("", talk[1] ?? "", true);
    return { ok: true, spoken: `Okay, you're talking to the ${talk[1]}.` };
  }
  await work(2000);
  if (/calendar/i.test(task.request)) return { ok: true, spoken: "You have a call at seven." };
  return { ok: true, spoken: "Done." };
};

describe("switchboard scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(): Promise<Sim> {
    sim = await createSim({ live: brain, agent });
    return sim;
  }

  async function openConversation(s: Sim): Promise<void> {
    await s.user.says("Hey Varys");
    await s.wait(1500);
  }

  it("'tell the tester…' goes to that agent, and its reply comes back with its name", async () => {
    const s = await start();
    const tester = s.agentOpens("Claude in web", "tester");
    const reviewer = s.agentOpens("Claude in api", "reviewer");
    await openConversation(s);
    await s.user.says("tell the tester to run the full suite");
    await s.wait(3000);

    expect(tester.inbox).toEqual(["run the full suite."]);
    expect(reviewer.inbox).toEqual([]);
    expect(s.heard()).toContain("tts: Okay, told the tester.");

    tester.says("All 212 tests pass.");
    await s.wait(5000);
    expect(s.heard()).toContain("tts: Claude in web says: All 212 tests pass.");
    expect(s.overlaps()).toEqual([]);
  });

  it("'let me talk to…' sends everything to that agent until 'back to Varys'", async () => {
    const s = await start();
    const reviewer = s.agentOpens("Claude in api", "reviewer");
    await openConversation(s);
    await s.user.says("let me talk to the reviewer");
    await s.wait(3000);
    await s.user.says("what do you think of the retry logic");
    await s.wait(3000);
    // In focus the agent answers like a conversation, without its name.
    reviewer.says("It retries too fast.");
    await s.wait(4000);
    await s.user.says("back to Varys");
    await s.wait(3000);
    await s.user.says("what's on my calendar tonight");
    await s.wait(6000);

    expect(reviewer.inbox).toEqual(["what do you think of the retry logic."]);
    expect(s.heard()).toEqual(
      expect.arrayContaining([
        "tts: Okay, you're talking to the reviewer.",
        "tts: It retries too fast.",
        "tts: Okay, back with you.",
        "tts: You have a call at seven.",
      ]),
    );
    expect(s.tasks.map((task) => task.request)).toEqual([
      "let me talk to the reviewer",
      "what's on my calendar tonight",
    ]);
  });

  it("talking to one agent ends when the conversation goes quiet", async () => {
    const s = await start();
    s.agentOpens("Claude in api", "reviewer");
    await openConversation(s);
    await s.user.says("let me talk to the reviewer");
    await s.wait(3000);
    expect(s.app.switchboard.focus()).toBe("Claude in api");
    await s.wait(40_000);

    expect(s.app.switchboard.focus()).toBeUndefined();
  });

  it("updates from two agents wait a moment and are said together", async () => {
    const s = await start();
    const tester = s.agentOpens("Claude in web", "tester");
    const reviewer = s.agentOpens("Claude in api", "reviewer");
    tester.says("Halfway through the suite", "update");
    await s.wait(1000);
    reviewer.says("Two files left to read", "update");
    await s.wait(8000);

    expect(s.heard()).toEqual([
      "tts: Claude in web says: Halfway through the suite. Claude in api says: Two files left to read.",
    ]);
  });

  it("news waits while the room is empty and is said when the user comes back", async () => {
    const s = await start();
    const tester = s.agentOpens("Claude in web", "tester");
    s.camera.personLeft();
    await s.wait(500);
    tester.says("The deploy finished.");
    tester.says("Logs look clean", "update");
    await s.wait(30_000);
    expect(s.heard()).toEqual([]);

    s.camera.personEntered();
    await s.wait(8000);
    expect(s.heard()).toEqual([
      "tts: While you were away: Claude in web says: The deploy finished. Logs look clean.",
    ]);
  });

  it("'check on all of them' is Claude's to answer, from what Varys tells it of every agent", async () => {
    const s = await start();
    const tester = s.agentOpens("Claude in web", "tester");
    const reviewer = s.agentOpens("Claude in api", "reviewer");
    tester.status("working", "running the suite");
    reviewer.status("approval", "needs a yes to push");
    reviewer.says("Found an old TODO", "fyi");
    await s.wait(500);
    await openConversation(s);
    await s.user.says("check on all of them");
    await s.wait(10_000);

    expect(tester.inbox).toEqual([]);
    expect(reviewer.inbox).toEqual([]);
    const prompt = s.tasks[0]?.prompt ?? "";
    expect(prompt).toContain("Claude in web is working: running the suite.");
    expect(prompt).toContain("Claude in api needs your approval: needs a yes to push.");
    expect(prompt).toContain("Claude in api: Found an old TODO");
  });
});
