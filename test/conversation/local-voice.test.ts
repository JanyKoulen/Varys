import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConductor } from "../../src/conversation/conductor.js";
import type { LiveTranscript } from "../../src/conversation/live-voice-parts.js";
import { createLocalVoice } from "../../src/conversation/local-voice.js";

describe("local voice", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const conductor = createConductor();
    /** What the user says next, one entry per listen. */
    const heard: string[] = [];
    let listens = 0;
    const voice = createLocalVoice({
      conductor,
      listen: async (_deviceId, _timeoutMs, signal) => {
        listens += 1;
        const next = heard.shift();
        if (next !== undefined) return next;
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return "";
      },
    });
    return { conductor, voice, heard, listens: () => listens };
  }

  it("hands on each thing the user says, and says nothing itself", async () => {
    const t = setup();
    const handedOn: string[] = [];
    t.heard.push("tell the game hello");
    const session = t.voice.start(
      {},
      async (words) => {
        handedOn.push(words);
      },
      "phone",
    );
    const transcripts: LiveTranscript[] = [];
    session.onTranscript((update) => transcripts.push(update));
    await vi.advanceTimersByTimeAsync(1000);
    expect(handedOn).toEqual(["tell the game hello"]);
    expect(transcripts).toEqual([{ speaker: "user", text: "tell the game hello" }]);
    await session.close();
    await session.ended;
    expect(session.endReason).toBe("close_requested");
  });

  it("hands on nothing once closed, even words it heard just before", async () => {
    const t = setup();
    const handedOn: string[] = [];
    t.heard.push("tell the game hello");
    const session = t.voice.start(
      {},
      async (words) => {
        handedOn.push(words);
      },
      "phone",
    );
    // Heard, and waiting a moment for more, as the conversation closes.
    await vi.advanceTimersByTimeAsync(100);
    await session.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(handedOn).toEqual([]);
  });

  it("goes on handing on what the user says after a hand-off failed", async () => {
    const said = ["tell the game hello", "tell the website hello"];
    const errors: string[] = [];
    const voice = createLocalVoice({
      conductor: createConductor(),
      onError: (message) => errors.push(message),
      // One thing said each second.
      listen: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return said.shift() ?? "";
      },
    });
    const handedOn: string[] = [];
    const session = voice.start(
      {},
      async (words) => {
        handedOn.push(words);
        if (handedOn.length === 1) throw new Error("the game went away");
      },
      "phone",
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(handedOn).toEqual(["tell the game hello", "tell the website hello"]);
    expect(errors).toEqual(["handing on failed: the game went away"]);
    await session.close();
  });

  it("leaves the answer to an agent's question to that agent", async () => {
    const t = setup();
    const handedOn: string[] = [];
    const session = t.voice.start(
      {},
      async (words) => {
        handedOn.push(words);
      },
      "phone",
    );
    await vi.advanceTimersByTimeAsync(100);
    const before = t.listens();
    const done = t.conductor.enter("phone", "asking");
    t.heard.push("yes");
    await vi.advanceTimersByTimeAsync(2000);
    // It stops listening until the question is answered.
    expect(t.listens()).toBe(before);
    expect(handedOn).toEqual([]);
    done();
    await vi.advanceTimersByTimeAsync(1000);
    expect(handedOn).toEqual(["yes"]);
    await session.close();
  });
});
