import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConductor } from "../../src/cli/conductor.js";
import type { LiveTranscript } from "../../src/cli/live-voice.js";
import { createLocalVoice } from "../../src/cli/local-voice.js";
import { unheardSpeech } from "../../src/voice/speech.js";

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
    const said: string[] = [];
    const voice = createLocalVoice({
      conductor,
      listen: async (_deviceId, _timeoutMs, signal) => {
        listens += 1;
        const next = heard.shift();
        if (next !== undefined) return next;
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return "";
      },
      startSpeech: () => {
        const speech = unheardSpeech();
        const end = speech.end.bind(speech);
        speech.end = (whole) => {
          if (whole !== undefined) said.push(whole);
          end(whole);
        };
        return speech;
      },
    });
    return { conductor, voice, heard, said, listens: () => listens };
  }

  it("hands on each thing the user says and says Varys's reply", async () => {
    const t = setup();
    const handedOn: string[] = [];
    t.heard.push("tell the game hello");
    const session = t.voice.start(
      {},
      async (words) => {
        handedOn.push(words);
        return { say: "Okay, told game." };
      },
      "phone",
    );
    const transcripts: LiveTranscript[] = [];
    session.onTranscript((update) => transcripts.push(update));
    await vi.advanceTimersByTimeAsync(1000);
    expect(handedOn).toEqual(["tell the game hello"]);
    expect(t.said).toEqual(["Okay, told game."]);
    expect(transcripts).toEqual([
      { speaker: "user", text: "tell the game hello" },
      { speaker: "assistant", text: "Okay, told game." },
    ]);
    await session.close();
    await session.ended;
    expect(session.endReason).toBe("close_requested");
  });

  it("says nothing itself when Claude answers", async () => {
    const t = setup();
    t.heard.push("what's the weather");
    const session = t.voice.start({}, async () => ({ say: "" }), "phone");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.said).toEqual([]);
    await session.close();
  });

  it("leaves the answer to an agent's question to that agent", async () => {
    const t = setup();
    const handedOn: string[] = [];
    const session = t.voice.start(
      {},
      async (words) => {
        handedOn.push(words);
        return { say: "" };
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
