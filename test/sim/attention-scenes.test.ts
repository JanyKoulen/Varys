import { afterEach, describe, expect, it } from "vitest";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim, type SimOptions } from "./sim.js";

// Staying in the conversation and paying attention: no wake word through long pauses, clear
// speech close to the device gets an answer or "Was that for me?", far sound is ignored, the
// user can talk over Varys, and whatever Varys hears and doesn't answer is traced with why.

/**
 * The live voice replies to small talk, goodbyes and stories itself, as it may: Varys doesn't say
 * those replies, Claude answers. It lets pass what it thinks isn't for it.
 */
const brain: LiveBrain = (heard) => {
  if (/^(hi|hello|how are you)/i.test(heard)) return { say: "Hi Alex, all good here." };
  if (/thanks varys|that's all/i.test(heard)) return { say: "Anytime." };
  if (/long story/i.test(heard)) return { say: tale };
  if (/tea|news anchor|is it raining|do it/i.test(heard)) return {};
  // Told what "Was that for me?" was about, it passes the answer on without a word.
  if (/^(yes|no)$/i.test(heard)) return { handOff: true };
  return { say: "On it.", handOff: true };
};

const story =
  "Here is the news. The build went green at noon. Sam merged the login fix after lunch. " +
  "Two reviews are still waiting on you. That's everything for now.";

const tale =
  "Once there was a lighthouse on a cliff above a restless sea. Its keeper polished the lens " +
  "every night, though no ships had passed for years. One winter a storm came in from the west, " +
  "and a small boat appeared in the dark, and the keeper lit the lamp and waited.";

const agent: AgentScript = async (task, { work, write, watch }) => {
  if (/make some tea|la la la/i.test(task.request)) return { ok: false, spoken: "" };
  if (/watch what i do/i.test(task.request)) {
    const ended = await watch(240_000);
    await work(1500);
    const told = ended?.includes("every Monday") === true;
    const done = told
      ? "Okay, every Monday at nine I'll file the agency's invoices."
      : "Time's up.";
    write(done);
    return { ok: true, spoken: done };
  }
  if (/watch my push-ups/i.test(task.request)) {
    write("Okay, go ahead. ");
    const ended = await watch(60_000);
    await work(1500);
    const seen =
      ended !== undefined && task.added.length > 0
        ? "Nine push-ups, nice and steady."
        : "Time's up.";
    write(seen);
    return { ok: true, spoken: `Okay, go ahead. ${seen}` };
  }
  if (/long story/i.test(task.request)) {
    await work(1000);
    for (const sentence of tale.split(/(?<=\.) /)) {
      write(`${sentence} `);
      await work(300);
    }
    return { ok: true, spoken: tale };
  }
  if (/desk at norrsken/i.test(task.request)) {
    write("Norrsken wrote back about the desks. A full-time desk costs SEK 4");
    await work(4000);
    write(",400 a month, plus VAT.");
    return {
      ok: true,
      spoken:
        "Norrsken wrote back about the desks. A full-time desk costs SEK 4,400 a month, plus VAT.",
    };
  }
  if (/open x/i.test(task.request)) {
    write("Opening X now, and I'll scroll through it. ");
    await work(8000);
    const added = task.added.length > 0 ? " I'm done scrolling, so no more waiting." : "";
    return { ok: true, spoken: `The top post on X is about the launch.${added}` };
  }
  if (/news/i.test(task.request)) {
    await work(1000);
    for (const sentence of story.split(/(?<=\.) /)) {
      write(`${sentence} `);
      await work(300);
    }
    return { ok: true, spoken: story };
  }
  if (/weather/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "Twelve degrees and dry." };
  }
  if (/raining/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "No, it's dry outside." };
  }
  if (/photo/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "I took it. Should I send it to Contact One?" };
  }
  if (/do it/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "Sent." };
  }
  if (/shorter/i.test(task.request)) {
    await work(1500);
    return { ok: true, spoken: "Done, it's two lines now." };
  }
  await work(1500);
  return { ok: true, spoken: "Done." };
};

/** Trace lines where Varys heard something and said why it stayed quiet. */
const quiet = (s: Sim) => s.trace.filter((line) => line.includes("stayed quiet about"));

describe("attention scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  async function start(options: Partial<SimOptions> = {}): Promise<Sim> {
    sim = await createSim({ live: brain, agent, quietSeconds: 180, ...options });
    return sim;
  }

  async function wake(s: Sim) {
    await s.user.says("Hey Varys");
    await s.wait(1500);
  }

  it("a follow-up two minutes later needs no wake word", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(6000);
    await s.wait(120_000);
    await s.user.says("and is it raining");
    await s.wait(6000);

    expect(s.live).toHaveLength(1);
    // The live voice let it pass, but the user said it close by in the conversation: it goes
    // on without "Was that for me?".
    expect(s.heard()).not.toContain("tts: Was that for me?");
    expect(s.tasks.map((task) => task.request)).toEqual([
      "what's the weather",
      "and is it raining",
    ]);
    expect(s.heard()).toContain("tts: No, it's dry outside.");
  });

  it("'yes, do it' to Claude's question goes to Claude, even when the live voice lets it pass", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("take a photo of me");
    await s.wait(8000);
    expect(s.heard()).toContain("tts: I took it. Should I send it to Contact One?");
    await s.user.says("yes, do it");
    await s.wait(8000);

    expect(s.tasks.map((task) => task.request)).toEqual(["take a photo of me", "yes, do it"]);
    expect(s.heard()).toContain("tts: Sent.");
    expect(quiet(s)).toEqual([]);
  });

  it("closes after three quiet minutes, with a soft tone", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(185_000);

    expect(s.lines.some((line) => line.includes("conversation ended (nobody spoke for 180s"))).toBe(
      true,
    );
    expect(s.heard().at(-1)).toBe("tone: closing");
  });

  it("a TV across the room is ignored, and the trace says why", async () => {
    const s = await start();
    await s.wait(s.tv.says("what's the weather like tomorrow in the north"));
    await s.wait(3000);

    expect(s.live).toHaveLength(0);
    expect(s.heard()).toEqual([]);
    expect(quiet(s)).toEqual([
      expect.stringContaining("it was quiet or far away, like another room, a TV or music"),
    ]);
  });

  it("a question said close to the device without the wake word gets 'Was that for me?'", async () => {
    const s = await start();
    await s.user.says("what's the weather");
    await s.wait(3000);
    expect(s.heard()).toEqual(["tts: Was that for me?"]);
    expect(s.tasks).toEqual([]);

    await s.user.says("yes");
    await s.wait(6000);
    expect(s.tasks.map((task) => task.request)).toEqual(["what's the weather"]);
    expect(s.heard()).toContain("tts: Twelve degrees and dry.");
  });

  it("'no' to 'Was that for me?' closes the conversation without a task", async () => {
    const s = await start();
    await s.user.says("can you pass me the salt");
    await s.wait(3000);
    await s.user.says("no");
    await s.wait(8000);

    expect(s.tasks).toEqual([]);
    expect(s.heard()).toEqual(["tts: Was that for me?", "tts: Okay.", "tone: closing"]);
    expect(s.lines.some((line) => line.includes("the user said it wasn't for Varys"))).toBe(true);
  });

  it("no answer to 'Was that for me?' closes it soon after", async () => {
    const s = await start();
    await s.user.says("what's the weather");
    await s.wait(15_000);

    expect(s.tasks).toEqual([]);
    expect(s.lines.some((line) => line.includes('nobody answered "Was that for me?"'))).toBe(true);
  });

  it("naming Varys without the wake word is answered at once", async () => {
    const s = await start();
    await s.user.says("Varys what's the weather");
    await s.wait(6000);

    expect(s.heard()).not.toContain("tts: Was that for me?");
    // Varys already heard the request, so it passes it on at once with "On it.", and the live
    // voice is told what was said rather than hearing it again and answering it twice.
    expect(s.live[0]?.heard).toEqual([]);
    expect(s.live[0]?.notes.join(" ")).toContain("Varys what's the weather");
    expect(s.heard()).toContain("tts: On it.");
    expect(s.heard()).toContain("tts: Twelve degrees and dry.");
    expect(s.tasks).toHaveLength(1);
  });

  it("a request said to Varys by name that trails off waits for the rest, and goes on as one", async () => {
    const s = await start();
    await s.user.says("Varys could you take a photo of me and...");
    await s.wait(1200);
    await s.user.says("email it to my iCloud");
    await s.wait(10_000);

    // Passed on at once, Claude would have answered half a request while the user still talked.
    expect(s.tasks.map((task) => task.request)).toEqual([
      "Varys could you take a photo of me and... email it to my iCloud",
    ]);
    expect(s.trace.some((line) => line.includes("the user trailed off: Varys waits"))).toBe(true);
    expect(s.heard()).toContain("tts: I took it. Should I send it to Contact One?");
  });

  it("a request said to Varys by name that trails off still goes on if the user says no more", async () => {
    const s = await start();
    await s.user.says("Varys could you take a photo of me and...");
    await s.wait(10_000);

    expect(s.tasks.map((task) => task.request)).toEqual([
      "Varys could you take a photo of me and...",
    ]);
    expect(s.heard()).toContain("tts: I took it. Should I send it to Contact One?");
  });

  it("small talk said to Varys by name goes to Claude at once, as quickly as a request", async () => {
    /** How long after the user stopped Claude got the words, said without the wake word. */
    const handedAfter = async (words: string) => {
      const s = await start();
      await s.user.says(words);
      const stoppedAt = Date.now();
      await s.wait(6000);
      // Varys already heard them: the live voice is never sent the audio to hear them again.
      expect(s.live[0]?.heard).toEqual([]);
      expect(s.tasks.map((task) => task.request)).toEqual([words]);
      await s.stop();
      sim = undefined;
      return (s.tasks[0]?.startedAt ?? Number.POSITIVE_INFINITY) - stoppedAt;
    };

    const request = await handedAfter("Varys what's the weather");
    const smallTalk = await handedAfter("Varys how are you");
    expect(smallTalk).toBeLessThanOrEqual(request);
    expect(smallTalk).toBeLessThan(1500);
  });

  it("a goodbye said to Varys by name takes the goodbye path at once", async () => {
    const s = await start();
    await s.user.says("bye Varys");
    await s.wait(6000);

    expect(s.live[0]?.heard).toEqual([]);
    expect(s.tasks).toEqual([]);
    expect(s.heard()).toEqual(["tts: Okay, talk soon.", "tone: closing"]);
  });

  it("close speech that isn't a request is left alone, and the trace says why", async () => {
    const s = await start();
    await s.user.says("I'm going to make some tea");
    await s.wait(3000);

    expect(s.live).toHaveLength(0);
    expect(quiet(s)).toEqual([
      expect.stringContaining(
        `stayed quiet about "I'm going to make some tea" on Phone: it didn't sound like a question or a request`,
      ),
    ]);
  });

  it("in a conversation, the user's words go to Claude to judge, and far sound is traced with why", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("I'm going to make some tea");
    await s.wait(6000);
    await s.wait(s.tv.says("this is your news anchor tonight"));
    await s.wait(6000);

    // No list of words decides: Claude reads it and says nothing, as it wasn't for Varys.
    expect(s.tasks.map((task) => task.request)).toEqual(["I'm going to make some tea"]);
    expect(s.heard()).toEqual(["chime:"]);
    expect(quiet(s)).toEqual([
      expect.stringContaining(
        `stayed quiet about "this is your news anchor tonight": it sounded far away, like a TV, music or someone else`,
      ),
    ]);
  });

  it("talking over Claude's answer stops it, and the live voice hears what was said", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("read me the news");
    await s.wait(3500);
    expect(s.heard().at(-1)).toMatch(/^tts: Here is the news/);

    const saidAt = s.now();
    await s.user.says("make it shorter");
    await s.wait(2500);
    const stoppedAt = s.played.findLast((entry) => entry.source === "tts")?.end ?? 0;
    // A few words over it are heard out first, so a quick "yeah" doesn't stop it; real words do.
    expect(stoppedAt - saidAt).toBeLessThan(3500);
    expect(s.now() - stoppedAt).toBeGreaterThan(0);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      true,
    );
    await s.wait(6000);
    expect(s.heard().join("\n")).not.toContain("That's everything for now.");
    expect(s.live[0]?.heard.at(-1)).toBe("make it shorter");
    expect(s.tasks.map((task) => task.request)).toEqual(["read me the news", "make it shorter"]);
    expect(s.heard()).toContain("tts: Done, it's two lines now.");
  });

  it("talking over Claude while it still works doesn't lose its answer, and the words join the request", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("open X and scroll through it");
    await s.wait(1500);
    expect(s.heard().at(-1)).toMatch(/^tts: Opening X now/);

    await s.user.says("how long is this going to take");
    await s.wait(12_000);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      true,
    );
    // One run: what was said over it joined the request instead of starting another.
    expect(s.tasks.map((task) => [task.request, task.added])).toEqual([
      ["open X and scroll through it", ["how long is this going to take"]],
    ]);
    // Its answer still came, after the interruption, without the part already said.
    expect(s.heard()).toContain(
      "tts: The top post on X is about the launch. I'm done scrolling, so no more waiting.",
    );
    expect(s.heard().filter((line) => line.includes("Opening X now"))).toHaveLength(1);
  });

  it("the rest of a sentence the user talked over is never said later, out of place", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("how much is a desk at Norrsken");
    await s.wait(1500);
    expect(s.heard().at(-1)).toBe("tts: Norrsken wrote back about the desks.");

    await s.user.says("and what about the part-time one");
    await s.wait(15_000);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      true,
    );
    // ",400 a month, plus VAT." alone would make no sense.
    expect(s.heard().join("\n")).not.toContain("400 a month");
  });

  it("an answer talked over for Varys's own reply is offered after it, and said on a yes", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("read me the news");
    await s.wait(3500);
    await s.user.says("talk to me through the phone");
    await s.wait(6000);
    expect(s.heard()).toContain("tts: Using the speaker of Phone.");
    expect(s.heard()).toContain("tts: You talked over my earlier answer. Want to hear it?");

    await s.user.says("yes");
    await s.wait(10_000);
    expect(s.heard().at(-1)).toBe(`tts: ${story}`);
  });

  it("an answer talked over by humming along is offered after, and said on a yes", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("read me the news");
    await s.wait(3500);
    await s.user.says("la la la, la la la la la");
    await s.wait(8000);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      true,
    );
    // Claude had nothing to say to the humming: the news isn't lost.
    expect(s.heard()).toContain("tts: You talked over my earlier answer. Want to hear it?");

    await s.user.says("yes");
    await s.wait(10_000);
    expect(s.heard().at(-1)).toBe(`tts: ${story}`);
  });

  it("an answer talked over by a new request isn't offered again", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("read me the news");
    await s.wait(3500);
    await s.user.says("what's the weather like tomorrow");
    await s.wait(8000);
    expect(s.heard().at(-1)).toBe("tts: Twelve degrees and dry.");
    expect(s.heard()).not.toContain("tts: You talked over my earlier answer. Want to hear it?");
  });

  it("'stop' said over a long story stops it at once", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("tell me a long story");
    await s.wait(4000);
    expect(s.heard().at(-1)).toMatch(/^tts: Once there was a lighthouse/);
    const saidAt = s.now();
    await s.user.says("stop");
    await s.wait(3000);
    const stoppedAt =
      s.played.findLast((entry) => entry.source === "tts" && tale.includes(entry.text.trim()))
        ?.end ?? 0;
    expect(stoppedAt - saidAt).toBeLessThan(2000);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      true,
    );
  });

  it("a question just after Varys said something goes to Claude without the name", async () => {
    const s = await start({ yourVoice: "known" });
    const chat = s.agentOpens("Claude in web");
    chat.says("Railway wrote about compensation for the outage.");
    await s.wait(6000);
    expect(s.heard().at(-1)).toMatch(/compensation for the outage/);
    await s.user.says("About that email, who qualifies for it?");
    await s.wait(8000);

    // Not ignored as a remark, and no "Was that for me?" round trip.
    expect(s.heard()).not.toContain("tts: Was that for me?");
    expect(s.tasks.map((task) => task.request)).toEqual([
      "About that email, who qualifies for it?",
    ]);
    expect(
      s.trace.some((line) => line.includes("without the wake word: it answered what Varys had")),
    ).toBe(true);
  });

  it("the same question, in a voice Varys can't tell, is asked about first", async () => {
    const s = await start();
    const chat = s.agentOpens("Claude in web");
    chat.says("Railway wrote about compensation for the outage.");
    await s.wait(6000);
    await s.user.says("About that email, who qualifies for it?");
    await s.wait(8000);

    // It may be someone else's question, or the user's to someone else.
    expect(s.heard()).toContain("tts: Was that for me?");
    expect(s.tasks).toEqual([]);
  });

  it("the same question half a minute after Varys spoke is left alone", async () => {
    const s = await start({ yourVoice: "known" });
    const chat = s.agentOpens("Claude in web");
    chat.says("Railway wrote about compensation for the outage.");
    await s.wait(6000);
    await s.wait(30_000);
    await s.user.says("About that email, who qualifies for it?");
    await s.wait(8000);

    expect(s.tasks).toEqual([]);
    expect(quiet(s).join("\n")).toContain("it didn't sound like a question or a request");
  });

  it("'stop' said from across the room stops a chat's news, with no conversation open", async () => {
    const s = await start();
    const chat = s.agentOpens("Claude in web");
    chat.says(story);
    await s.wait(4000);
    expect(s.heard().at(-1)).toMatch(/^tts: .*Here is the news/);
    const saidAt = s.now();
    await s.wait(s.hears({ source: "user", text: "stop", levelDb: -45 }));
    await s.wait(3000);
    const stoppedAt = s.played.findLast((entry) => entry.source === "tts")?.end ?? 0;
    expect(stoppedAt - saidAt).toBeLessThan(2500);
    expect(s.heard().join("\n")).not.toContain("That's everything for now.");
    expect(
      s.lines.some((line) => line.includes('stopped talking on Phone: the user said "stop"')),
    ).toBe(true);
    // It wasn't a request.
    expect(s.tasks).toEqual([]);
  });

  it("'I'm done' said from the floor ends a watch at once, and Claude says how it went", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("watch my push-ups");
    await s.wait(8000);
    // Out of breath and down on the floor, far from the phone.
    await s.wait(s.hears({ source: "user", text: "Uff. I'm done", levelDb: -45 }));
    await s.wait(6000);
    expect(
      s.lines.some((line) => line.includes(`stopped watching, as the user said "Uff. I'm done"`)),
    ).toBe(true);
    expect(s.heard()).toContain("tts: Nine push-ups, nice and steady.");
    // More of the same request, not a new one, and not a goodbye.
    expect(s.tasks.map((task) => task.request)).toEqual(["watch my push-ups"]);
    expect(s.tasks[0]?.added).toEqual(["Uff. I'm done"]);
    expect(s.heard()).not.toContain("tts: Okay, talk soon.");
  });

  it("keeps what the user says while showing a task, and 'done, do this every Monday' ends it", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("watch what I do");
    await s.wait(8000);
    await s.user.says("these are the invoices from the agency");
    await s.wait(10_000);
    await s.user.says("now I put them in this folder");
    await s.wait(10_000);
    await s.user.says("Done, do this every Monday.");
    await s.wait(6000);
    // Talking Varys through it went with the watch, not to Claude as more of the request.
    expect(s.noted).toEqual([
      "these are the invoices from the agency",
      "now I put them in this folder",
    ]);
    expect(
      s.lines.some((line) =>
        line.includes('stopped watching, as the user said "Done, do this every Monday."'),
      ),
    ).toBe(true);
    expect(s.heard()).toContain("tts: Okay, every Monday at nine I'll file the agency's invoices.");
    expect(s.tasks.map((task) => task.request)).toEqual(["watch what I do"]);
    expect(s.tasks[0]?.added).toEqual(["Done, do this every Monday."]);
  });

  it("'okay' said over a story lets it go on", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("tell me a long story");
    await s.wait(4000);
    await s.user.says("okay");
    await s.wait(3000);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      false,
    );
  });

  it("'stop' said over Claude's answer stops it, 'okay great' lets it go on", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("read me the news");
    await s.wait(3500);
    await s.user.says("okay great");
    await s.wait(2500);
    expect(s.lines.some((line) => line.includes("the user talked over Varys"))).toBe(false);
    // Varys turned itself down as soon as the user spoke, and back up once it was only "okay".
    expect(s.ducks).toEqual(["down", "up"]);
    expect(quiet(s)).toEqual([
      expect.stringContaining(
        `stayed quiet about "okay great", said over Varys: it sounded like an acknowledgement`,
      ),
    ]);

    await s.user.says("stop");
    await s.wait(4000);
    expect(s.lines.some((line) => line.includes("the user talked over Varys, so it stopped"))).toBe(
      true,
    );
    expect(s.heard()).toContain("tts: Okay, I stopped.");
    expect(s.heard().join("\n")).not.toContain("That's everything for now.");
    expect(s.ducks.slice(2, 3)).toEqual(["down"]);
  });

  it("'never mind' over Claude's answer stops it like 'stop', and 'wait' only stops the talking", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("read me the news");
    await s.wait(3500);
    await s.user.says("never mind");
    await s.wait(4000);
    expect(s.heard()).toContain("tts: Okay, I stopped.");
    expect(s.heard().join("\n")).not.toContain("That's everything for now.");

    await s.user.says("tell me a long story");
    await s.wait(4000);
    await s.user.says("wait");
    await s.wait(4000);
    expect(s.lines.filter((line) => line.includes("the user talked over Varys"))).toHaveLength(2);
    expect(s.heard().filter((line) => line === "tts: Okay, I stopped.")).toHaveLength(1);
    expect(s.lines.some((line) => line.includes('stopped talking, as the user said "wait"'))).toBe(
      true,
    );
    // Neither was a new request for Claude.
    expect(s.tasks.map((task) => task.request)).toEqual([
      "read me the news",
      "tell me a long story",
    ]);
  });

  it("'thanks Varys' closes the conversation once Varys has said goodbye", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("thanks Varys that's all");
    await s.wait(8000);

    expect(s.heard()).toEqual(["chime:", "tts: Okay, talk soon.", "tone: closing"]);
    expect(s.lines.some((line) => line.includes("conversation ended (the user said goodbye"))).toBe(
      true,
    );
  });

  it("closes when the camera sees the user leave, after Claude has answered", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(21_000);
    s.camera.personLeft();
    await s.wait(10_000);

    expect(s.heard()).toEqual([
      "chime:",
      "tts: On it.",
      "tts: Twelve degrees and dry.",
      "tone: closing",
    ]);
    expect(
      s.lines.some((line) => line.includes("conversation ended (the camera saw the user leave")),
    ).toBe(true);
  });

  it("stays open when the camera misses the user while they are still talking", async () => {
    const s = await start();
    await wake(s);
    await s.user.says("what's the weather");
    await s.wait(500);
    // A camera at a desk loses sight of the user mid-conversation.
    s.camera.personLeft();
    await s.wait(10_000);
    await s.user.says("and tomorrow");
    await s.wait(10_000);

    expect(s.lines.some((line) => line.includes("conversation ended"))).toBe(false);
    expect(s.lines.some((line) => line.includes("the user spoke just now"))).toBe(true);
    expect(s.heard()).not.toContain("tone: closing");
  });

  it("with attention off, only the wake word opens a conversation", async () => {
    const s = await start({ attention: false });
    await s.user.says("what's the weather");
    await s.wait(3000);

    expect(s.live).toHaveLength(0);
    expect(s.heard()).toEqual([]);
  });
});
