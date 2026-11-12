import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { describeReport, loadTape, type Replayed, replay } from "./replay.js";

// Conversations played back from tapes (see replay.ts): the live voice does what it really did
// on the Mac, silences, late hand-offs and odd cuts included. The tapes here are written by hand
// after real ones, with made-up words. Scenes marked `it.fails` still go wrong today; the change
// that fixes one flips it to `it`.

const tapes = fileURLToPath(new URL("./tapes/", import.meta.url));

describe("replayed conversations", () => {
  let played: Replayed | undefined;

  afterEach(async () => {
    await played?.sim.stop();
    played = undefined;
  });

  async function play(name: string): Promise<Replayed> {
    played = await replay(await loadTape(`${tapes}${name}.jsonl`));
    return played;
  }

  describe.each(readdirSync(tapes).filter((name) => name.endsWith(".jsonl")))("%s", (file) => {
    it("plays without Varys getting any worse at what it already gets right", async () => {
      const { report } = await play(file.replace(/\.jsonl$/, ""));
      const why = describeReport(report).join("\n");

      expect(report.leaks, why).toEqual([]);
      expect(report.askedTheUser, why).toBe(0);
      expect(report.cancelled, why).toEqual([]);
      expect(report.stoppedUnasked, why).toBe(0);
      expect(report.overUser, why).toBe(0);
      expect(report.missed, why).toBe(0);
      // Before, Varys waited five seconds on a live voice that said nothing.
      expect(report.slowestMs ?? 0, why).toBeLessThan(3000);
    });
  });

  it("words Varys stayed quiet about don't come back at the front of the next request", async () => {
    const { report } = await play("ignored-speech-joins-next-request");

    // On the Mac the video's words went to Claude glued to the front of the song request.
    expect(report.requests.map((request) => request.words)).toEqual([
      "Check the weather for the weekend.",
      "Perfect. Could you play some jazz?",
    ]);
  });

  it("the user's own words in a conversation go to Claude without 'Was that for me?'", async () => {
    const { report } = await play("was-that-for-me");
    const asked = report.requests.flatMap((request) => [request.words, ...request.added]);

    expect(report.said.map((entry) => entry.text)).not.toContain("Was that for me?");
    expect(asked.some((words) => /what sound I'm making now/i.test(words))).toBe(true);
    // Asked while Claude was still looking for the song, it joins that request.
    expect(asked.some((words) => /did you find the song/i.test(words))).toBe(true);
  });

  it("a second request for the same project joins the first, which keeps running", async () => {
    const { report } = await play("one-thought-two-requests");
    const project = report.requests.filter((request) => request.folder !== undefined);

    // On the Mac the second closed the project's chat, and Varys said "Okay, I stopped." Now
    // the whole thought goes as one request (below), so there is no second one to join.
    expect(project).toHaveLength(1);
    expect(project[0]?.cancelled).toBe(false);
    expect(report.said.map((entry) => entry.text).join(" ")).not.toMatch(/stopped/i);
  });

  it("one thought said with a breath in it goes to Claude as one request", async () => {
    const { report } = await play("one-thought-two-requests");
    const why = describeReport(report).join("\n");

    // The live voice hands on at the breath, while the user goes on: Varys waits for the
    // microphone to hear them stop, and passes on the whole thought.
    expect(report.splits, why).toEqual([]);
    expect(report.requests[0]?.words, why).toMatch(/tell me more about it\? The quality itself/);
  });
});
