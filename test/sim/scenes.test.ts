import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// Whole scenes of Varys at home, played on a fake clock. Each one is a moment that has gone
// wrong on the real thing, written as it should go. Scenes marked `it.fails` still go wrong
// today; the change that fixes one flips it to `it`.

const walkIn = `---
on: person_entered
greeting: "Welcome back"
---
Someone came in. Summarise new mail in one sentence.
`;

/** Lines of the song in the music scene; one sounds like a request to stop. */
const lyrics = [
  "baby don't stop now",
  "dancing through the night",
  "stop the music in my head",
  "baby don't stop now",
];

/** GPT-Live hands off anything that sounds like a task and answers the rest briefly. */
const brain: LiveBrain = (heard) => {
  // As its instructions say, the model stays silent for song lyrics.
  if (lyrics.some((line) => heard.includes(line))) return {};
  // The user trails off mid-request; the model waits for the rest.
  if (heard.endsWith("…")) return {};
  if (/\b(calendar|pull request|branch|check|open|push|play|stop)\b/i.test(heard)) {
    return { say: "On it.", handOff: true };
  }
  return { say: "Okay." };
};

const agent: AgentScript = async (task, { work, signal }) => {
  if (task.kind === "routine" && task.prompt.includes("build_failed")) {
    await work(3000);
    return { ok: true, spoken: "The build failed: three tests." };
  }
  if (task.kind === "routine") {
    await work(4000);
    return { ok: true, spoken: "You have two new emails." };
  }
  if (/calendar/i.test(task.request)) {
    await work(3000);
    return { ok: true, spoken: "You have a call with Sam at seven." };
  }
  if (/don't open|just push/i.test(task.request)) {
    await work(3000);
    return { ok: true, spoken: "I pushed the branch." };
  }
  if (/pull request/i.test(task.request)) {
    await work(20_000);
    if (signal?.aborted === true) return { ok: false, spoken: "", error: "cancelled" };
    return { ok: true, spoken: "I opened the pull request." };
  }
  if (/play some music/i.test(task.request)) {
    await work(4000);
    return { ok: true, spoken: "Playing your playlist." };
  }
  await work(1000);
  return { ok: true, spoken: "Done." };
};

describe("scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, ...options });
    return sim;
  }

  /** Wakes Varys on the phone and waits until the conversation can talk. */
  async function openConversation(s: Sim): Promise<void> {
    await s.user.says("Hey Varys");
    await s.wait(1500);
  }

  it("the live voice's filler comes at once and Claude answers in its own words", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("what's on my calendar tonight");
    await s.wait(10_000);

    expect(s.tasks.map((task) => task.request)).toEqual(["what's on my calendar tonight"]);
    expect(s.heard()).toEqual(["chime:", "tts: On it.", "tts: You have a call with Sam at seven."]);
    expect(s.overlaps()).toEqual([]);
    // The live voice kept quiet about it, and isn't told it, so it can't say it again.
    expect(s.live[0]?.said).toEqual(["On it."]);
    expect(s.live[0]?.notes).toEqual([]);
  });

  it("a conversation leaves a trace of what was heard, asked, done and said", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("what's on my calendar tonight");
    await s.wait(10_000);
    await s.wait(31_000);

    const trace = s.trace.join("\n");
    expect(trace).toContain('Phone heard: "what\'s on my calendar tonight"');
    expect(trace).toContain("the user's words, as handed on:\n    what's on my calendar tonight");
    expect(trace).toMatch(/asked claude-code[^\n]*\n {4}/);
    expect(trace).toMatch(/claude-code answered after \d+\.\ds\n {4}You have a call with Sam/);
    expect(trace).toContain('Varys: "You have a call with Sam at seven."');
    expect(trace).toMatch(/conversation ended \(nobody spoke for 30s; Varys last spoke/);
  });

  it("walk-in while the user is talking: the greeting and the news don't play over Varys", async () => {
    const s = await start({ routines: { "walk-in": walkIn } });
    // The user walks in talking: the camera sees them as the conversation opens.
    await s.user.says("Hey Varys");
    s.camera.personEntered();
    await s.wait(200);
    await s.user.says("what's on my calendar tonight");
    // The routine's file reads take real time, which the fake clock doesn't wait for.
    await s.waitWhileReading(15_000, () => !s.heard().includes("tts: You have two new emails."));

    expect(s.overlaps()).toEqual([]);
    expect(s.heard()).toEqual(
      expect.arrayContaining(["tts: Welcome back", "tts: You have two new emails."]),
    );
  });

  it("an agent's event runs the user's routine, and its news waits for Varys to finish", async () => {
    const buildFailed = "---\non: build_failed\n---\nTell me in one sentence what failed.\n";
    const s = await start({ routines: { "build-failed": buildFailed } });
    await openConversation(s);
    await s.user.says("what's on my calendar tonight");
    await s.wait(500);
    s.agentEmits("Claude in my-app", "build_failed", "3 tests fail");
    await s.waitWhileReading(15_000, () => !s.tasks.some((task) => task.kind === "routine"));

    expect(s.tasks.some((task) => task.prompt.includes("<data>3 tests fail</data>"))).toBe(true);
    expect(s.overlaps()).toEqual([]);
    expect(s.heard()).toEqual(
      expect.arrayContaining([
        "tts: You have a call with Sam at seven.",
        "tts: The build failed: three tests.",
      ]),
    );
  });

  it("switching on the light runs a lights_on routine's greeting at once", async () => {
    const lightsOn = '---\non: lights_on\ngreeting: "Good evening"\n---\nSay nothing more.\n';
    const s = await start({ routines: { "lights-on": lightsOn } });
    s.camera.lightsOn();
    await s.wait(10_000);

    expect(s.heard()[0]).toBe("tts: Good evening");
  });

  it("switching on the light gets the walk-in's agent ready without running it", async () => {
    const s = await start({ routines: { "walk-in": walkIn } });
    s.camera.lightsOn();
    await s.wait(60_000);
    expect(s.tasks).toEqual([]);
    expect(s.heard()).toEqual([]);

    s.camera.personEntered();
    await s.waitWhileReading(10_000, () => s.tasks.length === 0);
    expect(s.tasks.map((task) => [task.kind, task.via])).toEqual([["routine", "session"]]);
    expect(s.heard()).toEqual(["tts: Welcome back", "tts: You have two new emails."]);
  });

  it("walk-in while Varys is talking: the news waits for Varys to finish", async () => {
    const s = await start({ routines: { "walk-in": walkIn } });
    await openConversation(s);
    await s.user.says("what's on my calendar tonight");
    await s.wait(3500);
    s.camera.personEntered();
    await s.waitWhileReading(15_000, () => !s.heard().includes("tts: You have two new emails."));

    expect(s.overlaps()).toEqual([]);
    expect(s.heard()).toEqual(
      expect.arrayContaining([
        "tts: You have a call with Sam at seven.",
        "tts: Welcome back",
        "tts: You have two new emails.",
      ]),
    );
  });

  it("a quick 'yeah sure' approves what the agent asked", async () => {
    const s = await start();
    await openConversation(s);
    const asked = s.agentAsks("Claude in Varys", "Can I push the branch?");
    // The user answers as soon as Varys has said the question.
    await s.wait(2500);
    await s.user.says("yeah sure");
    await s.wait(5000);

    expect(asked.answer).toBe("yeah sure");
    expect(s.tasks).toEqual([]);
    expect(s.overlaps()).toEqual([]);
  });

  it("a 'yeah sure' said over the end of the question still counts", async () => {
    const s = await start();
    await openConversation(s);
    const asked = s.agentAsks("Claude in Varys", "Can I push the branch to GitHub now?");
    await s.wait(1500);
    await s.user.says("yeah sure");
    await s.wait(5000);

    expect(asked.answer).toBe("yeah sure");
    expect(s.tasks).toEqual([]);
  });

  it("an answer to an agent's question goes to that agent, not into a new task", async () => {
    const s = await start();
    await openConversation(s);
    const asked = s.agentAsks("Codex in web", "Which branch should I deploy, main or staging?");
    await s.wait(3500);
    // GPT-Live takes "the staging branch" for a task and hands it off.
    await s.user.says("the staging branch please");
    await s.wait(10_000);

    expect(asked.answer).toBe("the staging branch please");
    expect(s.tasks).toEqual([]);
  });

  it("an agent's question with no conversation open is asked aloud and answered", async () => {
    const s = await start();
    const asked = s.agentAsks("Claude in Varys", "Can I push the branch?");
    // The question takes 2.7 s to say; the user answers once it has played.
    await s.wait(3000);
    await s.user.says("yes go ahead");
    await s.wait(1000);

    expect(s.heard()).toEqual(["tts: Claude in Varys asks: Can I push the branch?"]);
    expect(asked.answer).toBe("yes go ahead");
  });

  it("two agents asking at once: one question at a time, each answer to its own agent", async () => {
    const s = await start();
    await openConversation(s);
    const claude = s.agentAsks("Claude in Varys", "Can I push the branch?");
    const codex = s.agentAsks("Codex in web", "Should I delete the old build?");
    await s.wait(2500);
    await s.user.says("yes");
    await s.wait(5000);
    await s.user.says("no keep it");
    await s.wait(5000);

    expect(claude.answer).toBe("yes");
    expect(codex.answer).toBe("no keep it");
    const questions = s.heard().filter((line) => line.includes("asks:"));
    expect(questions).toEqual([
      "tts: Claude in Varys asks: Can I push the branch?",
      "tts: Codex in web asks: Should I delete the old build?",
    ]);
    expect(s.overlaps()).toEqual([]);
  });

  it("an agent asking while the conversation connects is asked in Varys's voice", async () => {
    const s = await start();
    await s.user.says("Hey Varys");
    const asked = s.agentAsks("Claude in Varys", "Can I push the branch?");
    await s.wait(4000);
    await s.user.says("yes");
    await s.wait(5000);

    expect(asked.answer).toBe("yes");
    expect(s.heard()).toContain("tts: Claude in Varys asks: Can I push the branch?");
    expect(s.overlaps()).toEqual([]);
  });

  it("words said before the question is asked are not taken as its answer", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("what's on my calendar tonight");
    // The agent asks while Varys is still giving the calendar answer.
    await s.wait(4300);
    const asked = s.agentAsks("Claude in Varys", "Can I push the branch?");
    await s.wait(700);
    await s.user.says("great thanks");
    await s.wait(4000);
    await s.user.says("yes");
    await s.wait(5000);

    // The question waits until Varys has stopped talking, so it is never asked over another
    // line. The live voice doesn't hear what is said while Claude's answer plays.
    expect(s.heard().slice(1)).toEqual([
      "tts: On it.",
      "tts: You have a call with Sam at seven.",
      "tts: Claude in Varys asks: Can I push the branch?",
      "tts: Okay.",
    ]);
    expect(asked.answer).toBe("yes");
    expect(s.overlaps()).toEqual([]);
  });

  it("music started by a request doesn't keep the conversation open or stop itself", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("play some music");
    await s.wait(8000);
    expect(s.heard()).toContain("tts: Playing your playlist.");

    const lastLine = s.now();
    await s.room.playsSong(Array.from({ length: 10 }, () => lyrics).flat());
    const songEnded = s.now();
    await s.wait(10_000);

    expect(s.tasks.map((task) => task.request)).toEqual(["play some music"]);
    const session = s.live[0];
    expect(session?.closed).toBe(true);
    // Lyrics Varys never answers hold it open a minute at most, so it closed before the song
    // ended, not when it did.
    const ended = s.lines.find((line) => line.includes("conversation ended"));
    const endedAt = Number(ended?.match(/^\+([\d.]+)s/)?.[1]) * 1000;
    expect(endedAt - lastLine).toBeLessThan(95_000);
    expect(endedAt).toBeLessThan(songEnded);
    expect(ended).toContain("likely music, TV or other people");
  });

  it("a long request with pauses isn't cut off before it reaches the agent", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("can you work…");
    await s.wait(20_000);
    await s.user.says("inside the Varys project…");
    await s.wait(20_000);
    await s.user.says("and check the open pull requests");
    await s.wait(10_000);

    expect(s.live).toHaveLength(1);
    expect(s.tasks.map((task) => task.request).join(" ")).toContain("check the open pull requests");
  });

  it("a change of mind mid-task stops the old task and does the new one", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("open a pull request for the fix");
    await s.wait(5000);
    await s.user.says("actually don't open a pull request, just push the branch");
    await s.wait(30_000);

    const opening = s.tasks.find((task) => task.request.startsWith("open a pull request"));
    expect(opening?.cancelled).toBe(true);
    expect(s.heard()).toContain("tts: I pushed the branch.");
    expect(s.heard()).not.toContain("tts: I opened the pull request.");
  });

  it("words that add to the task while it runs still join it", async () => {
    const s = await start();
    await openConversation(s);
    await s.user.says("open a pull request for the fix");
    await s.wait(5000);
    await s.user.says("and check the tests pass first");
    await s.wait(30_000);

    expect(s.tasks.map((task) => [task.request, task.added, task.cancelled])).toEqual([
      ["open a pull request for the fix", ["and check the tests pass first"], false],
    ]);
    expect(s.heard()).toContain("tts: I opened the pull request.");
  });
});

// A Claude Code session the user opened (terminal, desktop app or IDE) hits "Allow?". Its
// PermissionRequest hook asks through Varys, and what the user says answers the prompt. In this
// file rather than their own, so the scenes don't compete for time with each other.

const backend = { id: "s-backend", folder: "/Users/alex/code/backend" };
const push = { command: "git push origin main", description: "Push the branch to GitHub" };
const allow = {
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
};

describe("approval scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(): Promise<Sim> {
    sim = await createSim({ live: brain, agent });
    return sim;
  }

  it("a session asks to push, the user says yes, and the prompt is allowed", async () => {
    const s = await start();
    const asked = s.sessionAsksPermission(backend, "Bash", push);
    await s.wait(2500);
    await s.user.says("yes go ahead");
    await s.wait(2000);

    expect(s.heard()).toEqual(["tts: Backend wants to push the branch to GitHub. Allow?"]);
    expect(asked.result).toEqual({ decision: "allow", answer: "yes go ahead" });
    expect(JSON.parse(asked.output ?? "")).toEqual(allow);
    expect(s.tasks).toEqual([]);
  });

  it("a session asks to send an email, the user says no, and it is denied", async () => {
    const s = await start();
    const asked = s.sessionAsksPermission(backend, "mcp__claude_ai_Gmail__send_message", {
      to: "sam@example.com",
      subject: "Invoice",
    });
    await s.wait(3500);
    await s.user.says("no don't send it");
    await s.wait(2000);

    expect(s.heard()).toEqual([
      "tts: Backend wants to use Gmail send message, to sam@example.com, subject Invoice. Allow?",
    ]);
    expect(asked.result?.decision).toBe("deny");
    expect(JSON.parse(asked.output ?? "")).toMatchObject({
      hookSpecificOutput: { decision: { behavior: "deny" } },
    });
  });

  it("nobody answers: asked once more, then the prompt stays on screen", async () => {
    const s = await start();
    const asked = s.sessionAsksPermission(backend, "Bash", push);
    await s.wait(90_000);

    expect(s.heard()).toEqual([
      "tts: Backend wants to push the branch to GitHub. Allow?",
      "tts: Just to check: should backend push the branch to GitHub? Yes or no?",
    ]);
    expect(asked.result?.decision).toBe("unclear");
    expect(asked.output).toBe("{}");
  });

  it("the user taps Allow on screen while Varys is asking: Varys stops asking", async () => {
    const s = await start();
    const asked = s.sessionAsksPermission(backend, "Bash", push);
    await s.wait(3500);
    asked.answeredOnScreen();
    await s.wait(60_000);

    expect(s.heard()).toEqual(["tts: Backend wants to push the branch to GitHub. Allow?"]);
    expect(asked.output).toBe("{}");
  });

  it("asked during an open conversation, the answer goes to the prompt, not into a task", async () => {
    const s = await start();
    await s.user.says("Hey Varys");
    await s.wait(1500);
    const asked = s.sessionAsksPermission(backend, "Bash", push);
    await s.wait(3500);
    await s.user.says("yeah sure");
    await s.wait(5000);

    expect(asked.result).toEqual({ decision: "allow", answer: "yeah sure" });
    expect(s.tasks).toEqual([]);
    expect(s.overlaps()).toEqual([]);
  });
});
