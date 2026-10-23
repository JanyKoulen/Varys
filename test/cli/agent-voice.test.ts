import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentVoice } from "../../src/cli/agent-voice.js";
import { createConductor } from "../../src/cli/conductor.js";
import { fakeAudioSink, fakeAudioSource, fakeWakeWord } from "../../src/core/fakes.js";
import { createSpeech, remainder } from "../../src/voice/speech.js";

/** A listen whose next result the test decides, like hearing the next thing said. */
function fakeListen() {
  const waiting: { timeoutMs: number; resolve: (text: string) => void }[] = [];
  const listen = (_deviceId: string, timeoutMs: number, signal: AbortSignal) =>
    new Promise<string>((resolve) => {
      const entry = { timeoutMs, resolve };
      waiting.push(entry);
      const timer = setTimeout(() => resolve(""), timeoutMs);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve("");
      });
    });
  return {
    listen,
    /** The user says something: the listen in progress hears it. */
    say(text: string) {
      waiting.splice(0).at(-1)?.resolve(text);
    },
  };
}

describe("agent voice", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(answer: (words: string) => string = () => "Done.") {
    const microphones = fakeAudioSource();
    const base = fakeWakeWord();
    const wakeWord = { ...base, accept: () => {}, forget: () => {} };
    const ears = fakeListen();
    const conductor = createConductor();
    const lines: string[] = [];
    const said: string[] = [];
    const tasks: string[] = [];
    let fresh = 0;
    const voice = createAgentVoice({
      microphones,
      speakers: fakeAudioSink(),
      wakeWord,
      listen: ears.listen,
      startSpeech: () => {
        let text = "";
        const speech = createSpeech({
          synthesize: async () => (async function* () {})(),
          play: async () => {},
        });
        return {
          ...speech,
          write: (piece: string) => {
            text += piece;
          },
          end: (whole?: string) => {
            text += remainder(text, whole ?? "");
            if (text.trim() !== "") said.push(text.trim());
            speech.end();
          },
          said: () => text.trim(),
        };
      },
      delegate: async (words) => {
        tasks.push(words);
        return answer(words);
      },
      conductor,
      log: (line) => lines.push(line),
      nameOf: () => "Phone",
      showTranscripts: true,
      idleMs: 30_000,
      onStartFresh: () => fresh++,
    });
    voice.watch("phone");
    return {
      voice,
      wake: () => base.wake("phone"),
      ears,
      conductor,
      lines,
      said,
      tasks,
      fresh: () => fresh,
    };
  }

  it("hands the user's words to the agent as heard and says its answer as written", async () => {
    const t = setup(() => "You have two messages. Sam asks about Friday. Priya sent the deck.");
    t.wake();
    await vi.advanceTimersByTimeAsync(0);
    t.ears.say("check my LinkedIn messages please");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.tasks).toEqual(["check my LinkedIn messages please"]);
    expect(t.said).toEqual(["You have two messages. Sam asks about Friday. Priya sent the deck."]);
    expect(t.lines).toContain('Phone heard: "check my LinkedIn messages please"');
  });

  it("joins what is said in quick succession into one request", async () => {
    const t = setup();
    t.wake();
    await vi.advanceTimersByTimeAsync(0);
    t.ears.say("check the open pull requests");
    await vi.advanceTimersByTimeAsync(300);
    t.ears.say("in the Varys repo");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.tasks).toEqual(["check the open pull requests in the Varys repo"]);
  });

  it("stays quiet when the agent has nothing to say, and closes after the quiet time", async () => {
    const t = setup(() => "");
    t.wake();
    await vi.advanceTimersByTimeAsync(0);
    t.ears.say("baby don't stop now");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.said).toEqual([]);
    expect(t.conductor.state("phone")).toBe("talking");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(t.conductor.state("phone")).toBe("idle");
    expect(t.lines.at(-1)).toMatch(/^conversation ended \(nobody spoke for 30s;/);
  });

  it("doesn't take an agent's answer as a request", async () => {
    const t = setup();
    t.wake();
    await vi.advanceTimersByTimeAsync(0);
    const leave = t.conductor.enter("phone", "asking", { mic: "answer" });
    t.ears.say("yes go ahead");
    await vi.advanceTimersByTimeAsync(2000);
    leave();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.tasks).toEqual([]);
  });

  it("starts fresh when asked, after saying so", async () => {
    const t = setup();
    t.wake();
    await vi.advanceTimersByTimeAsync(0);
    t.ears.say("let's start fresh");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.said).toEqual(["Okay, starting fresh."]);
    expect(t.fresh()).toBe(1);
    expect(t.tasks).toEqual([]);
  });

  it("ends the conversation when the device goes away", async () => {
    const t = setup();
    const stop = t.voice.watch("phone");
    t.wake();
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(t.lines.at(-1)).toMatch(/^conversation ended \(the device disconnected;/);
    expect(t.conductor.state("phone")).toBe("idle");
  });
});
