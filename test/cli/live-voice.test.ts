import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConductor } from "../../src/cli/conductor.js";
import type { Routed, TaskRun } from "../../src/cli/conversation-router.js";
import {
  createLiveVoice,
  type LiveTranscript,
  type LiveVoiceParts,
  type LiveVoiceSession,
} from "../../src/cli/live-voice.js";
import {
  audioStreamOf,
  fakeAudioSink,
  fakeAudioSource,
  fakeWakeWord,
  silence,
} from "../../src/core/fakes.js";
import type { HandOff, VoiceProfile } from "../../src/core/providers.js";
import type { Speech } from "../../src/voice/speech.js";

interface FakeSession extends LiveVoiceSession {
  sent: Int16Array[];
  told: string[];
  informed: string[];
  profile: VoiceProfile;
  handOff: HandOff;
  say(update: LiveTranscript): void;
  end(reason: string): void;
  closed: boolean;
}

function fakeConversation() {
  const sessions: FakeSession[] = [];
  return {
    sessions,
    start(profile: VoiceProfile, handOff: HandOff): LiveVoiceSession {
      const handlers = new Set<(update: LiveTranscript) => void>();
      let resolve = () => {};
      const ended = new Promise<void>((done) => {
        resolve = done;
      });
      const session: FakeSession = {
        sent: [],
        told: [],
        informed: [],
        profile,
        handOff,
        closed: false,
        endReason: undefined,
        audio: audioStreamOf([silence(160, 16_000)]),
        ended,
        sendAudio(samples) {
          session.sent.push(samples);
        },
        tell(text) {
          session.told.push(text);
          return true;
        },
        inform(text) {
          session.informed.push(text);
          return true;
        },
        onTranscript(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        say(update) {
          for (const handler of handlers) handler(update);
        },
        end(reason) {
          (session as { endReason: string | undefined }).endReason = reason;
          resolve();
        },
        async close() {
          session.closed = true;
          session.end("close_requested");
        },
      };
      sessions.push(session);
      return session;
    },
  };
}

/** Claude's words as said, kept as a list; each speech is done once it ends. */
function fakeSpeech(said: string[]): Speech {
  let text = "";
  let stopped = false;
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    write(piece) {
      text += piece;
    },
    end(whole) {
      text = whole ?? text;
      if (text !== "") said.push(text);
      finish();
    },
    stop() {
      stopped = true;
      finish();
    },
    get stopped() {
      return stopped;
    },
    done,
    said: () => text,
  };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** Claude's answer, written in two pieces. */
const answering: TaskRun = async (onText) => {
  onText("Done, ");
  return "Done, the issue is created.";
};

describe("live voice", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(overrides: Partial<LiveVoiceParts> = {}) {
    const microphones = fakeAudioSource();
    const speakers = fakeAudioSink();
    const accepted: string[] = [];
    const base = fakeWakeWord();
    const wakeWord = {
      ...base,
      accept: (deviceId: string) => accepted.push(deviceId),
      forget: () => {},
    };
    const conversation = fakeConversation();
    const lines: string[] = [];
    const routed: string[] = [];
    const spoken: string[] = [];
    const speeches: Speech[] = [];
    let speaking = false;
    const live = createLiveVoice({
      microphones,
      speakers,
      speaking: { isSpeaking: () => speaking },
      wakeWord,
      conversation,
      profile: () => ({ userName: "alex", digest: "- 08:30 someone came in" }),
      route: async (words): Promise<Routed> => {
        routed.push(words);
        return { answer: answering };
      },
      startSpeech: () => {
        const speech = fakeSpeech(spoken);
        speeches.push(speech);
        return speech;
      },
      log: (line) => lines.push(line),
      nameOf: (id) => (id === "computer" ? "This computer" : id),
      showTranscripts: false,
      idleMs: 30_000,
      ...overrides,
    });
    return {
      live,
      microphones,
      speakers,
      accepted,
      wake: base.wake,
      conversation,
      lines,
      routed,
      spoken,
      speeches,
      setSpeaking: (value: boolean) => {
        speaking = value;
      },
    };
  }

  it("feeds the wake word until 'Hey Varys', then streams that microphone to a live session", async () => {
    const t = setup();
    t.live.watch("computer");

    t.microphones.emit("computer", new Int16Array(160));
    expect(t.accepted).toEqual(["computer"]);

    t.wake("computer");
    await flush();
    expect(t.conversation.sessions).toHaveLength(1);
    expect(t.conversation.sessions[0]?.profile).toEqual({
      userName: "alex",
      digest: "- 08:30 someone came in",
    });

    t.microphones.emit("computer", new Int16Array(320));
    expect(t.accepted).toEqual(["computer"]);
    expect(t.conversation.sessions[0]?.sent.map((audio) => audio.length)).toEqual([320]);
    expect(t.speakers.played.map((play) => play.deviceId)).toEqual(["computer"]);
    expect(t.lines).toContain("heard Hey Varys on This computer, listening…");
    expect(t.lines).toContain("conversation started on This computer");
  });

  it("leaves the microphone alone while an agent hears its answer there", async () => {
    const conductor = createConductor();
    const t = setup({ conductor });
    t.live.watch("computer");
    let done = conductor.enter("computer", "asking", { mic: "answer" });
    t.microphones.emit("computer", new Int16Array(160));
    expect(t.accepted).toEqual([]);
    // No conversation opens over a question.
    t.wake("computer");
    await flush();
    expect(t.conversation.sessions).toEqual([]);

    done();
    t.wake("computer");
    await flush();
    expect(conductor.state("computer")).toBe("talking");
    done = conductor.enter("computer", "asking", { mic: "answer" });
    t.microphones.emit("computer", new Int16Array(320));
    expect(t.conversation.sessions[0]?.sent).toEqual([]);
    done();
    t.microphones.emit("computer", new Int16Array(320));
    expect(t.conversation.sessions[0]?.sent.map((audio) => audio.length)).toEqual([320]);
  });

  it("says an agent's message in the open conversation's voice", async () => {
    const t = setup();
    t.live.watch("computer");
    expect(t.live.say?.("computer", "Claude asks: ready?")).toBeUndefined();

    t.wake("computer");
    await flush();
    let said = false;
    void t.live.say?.("computer", "Claude asks: ready?")?.then(() => {
      said = true;
    });
    expect(t.conversation.sessions[0]?.told).toEqual(["Claude asks: ready?"]);
    t.setSpeaking(true);
    await vi.advanceTimersByTimeAsync(500);
    // A pause between sentences isn't the end.
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(300);
    t.setSpeaking(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(said).toBe(false);
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(900);
    expect(said).toBe(true);
  });

  it("waits for a connecting conversation instead of speaking over it", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    const ready = { now: false };
    if (session !== undefined) {
      session.tell = (text) => {
        if (!ready.now) return false;
        session.told.push(text);
        return true;
      };
    }
    let said: boolean | undefined;
    void t.live.say?.("computer", "You have one new email.")?.then((value) => {
      said = value;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(session?.told).toEqual([]);
    ready.now = true;
    await vi.advanceTimersByTimeAsync(7000);
    expect(session?.told).toEqual(["You have one new email."]);
    expect(said).toBe(true);

    ready.now = false;
    let second: boolean | undefined;
    void t.live.say?.("computer", "Never ready.")?.then((value) => {
      second = value;
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(second).toBe(false);
  });

  it("asks an agent's question in the conversation and hears the answer there", async () => {
    const t = setup();
    t.live.watch("computer");
    const signal = new AbortController().signal;
    expect(t.live.ask?.("computer", "Claude wants to save the photo. Allow?", signal)).toBe(
      undefined,
    );

    t.wake("computer");
    await flush();
    let answer: string | undefined;
    void t.live
      .ask?.("computer", "Claude wants to save the photo. Allow?", signal)
      ?.then((text) => {
        answer = text;
      });
    const session = t.conversation.sessions[0];
    expect(session?.told).toEqual(["Claude wants to save the photo. Allow?"]);
    // Said before the question, so about something else.
    session?.say({ speaker: "user", text: "hm" });
    session?.say({ speaker: "assistant", text: "Claude wants to save the photo. Allow?" });
    // The microphone keeps going to the conversation, which hears the answer, even a quick one.
    t.microphones.emit("computer", new Int16Array(160));
    expect(session?.sent).toHaveLength(1);
    session?.say({ speaker: "user", text: "Yes, " });
    session?.say({ speaker: "user", text: "go ahead." });
    expect(answer).toBeUndefined();
    session?.say({ speaker: "assistant", text: "Okay." });
    await flush();
    expect(answer).toBe("Yes, go ahead.");
  });

  it("takes the answer once the user pauses, or nothing if asked to stop", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    let answer: string | undefined;
    void t.live.ask?.("computer", "Allow?", new AbortController().signal)?.then((text) => {
      answer = text;
    });
    // The model never said it; words after it should have are the answer.
    await vi.advanceTimersByTimeAsync(6000);
    t.conversation.sessions[0]?.say({ speaker: "user", text: "no" });
    await vi.advanceTimersByTimeAsync(1400);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(answer).toBe("no");

    const stop = new AbortController();
    let second: string | undefined;
    void t.live.ask?.("computer", "Allow?", stop.signal)?.then((text) => {
      second = text;
    });
    stop.abort();
    await flush();
    expect(second).toBe("");
  });

  it("doesn't hand an answer to an agent's question on anywhere else", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    void t.live.ask?.("computer", "What are you working on?", new AbortController().signal);
    session?.say({ speaker: "assistant", text: "What are you working on?" });
    session?.say({ speaker: "user", text: "Testing Varys." });
    expect((await session?.handOff("Testing Varys."))?.context).toContain("already has it");
    session?.say({ speaker: "assistant", text: "Mhm." });
    await flush();
    expect((await session?.handOff("Testing Varys."))?.say).toBe("");
    expect(t.routed).toEqual([]);

    await vi.advanceTimersByTimeAsync(9000);
    await session?.handOff("Check my email.");
    expect(t.routed).toEqual(["Check my email."]);
  });

  it("asks once Varys has stopped talking, or gives the question back if it can't", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    t.setSpeaking(true);
    let answer: string | undefined;
    void t.live.ask?.("computer", "Allow?", new AbortController().signal)?.then((text) => {
      answer = text;
    });
    session?.say({ speaker: "user", text: "great thanks" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(session?.told).toEqual([]);
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(session?.told).toEqual(["Allow?"]);
    session?.say({ speaker: "assistant", text: "Allow?" });
    session?.say({ speaker: "user", text: "yes" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(answer).toBe("yes");

    if (session !== undefined) session.tell = () => false;
    let given: string | undefined = "not yet";
    void t.live.ask?.("computer", "Still there?", new AbortController().signal)?.then((text) => {
      given = text;
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(given).toBeUndefined();
  });

  it("tells the conductor when it talks, works and asks", async () => {
    const conductor = createConductor();
    let finish = (_text: string) => {};
    const t = setup({
      conductor,
      route: async () => ({
        answer: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    expect(conductor.state("computer")).toBe("talking");
    const session = t.conversation.sessions[0];
    await session?.handOff("Check my email.");
    expect(conductor.state("computer")).toBe("working");
    finish("No new email.");
    await flush();
    expect(conductor.state("computer")).toBe("talking");
    void t.live.ask?.("computer", "Allow?", new AbortController().signal);
    expect(conductor.state("computer")).toBe("asking");
    session?.end("closed");
    await flush();
    // The answer may still be passed on for a moment after the conversation ends.
    await vi.advanceTimersByTimeAsync(8000);
    expect(conductor.state("computer")).toBe("idle");
  });

  it("has Claude answer out loud while the live voice keeps quiet, and tells it what was said", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];

    session?.say({ speaker: "user", text: "create an issue " });
    session?.say({ speaker: "user", text: "about the flaky test" });
    session?.say({ speaker: "assistant", text: "On it." });
    const result = await session?.handOff("create an issue about the flaky test");
    expect(result?.say).toBe("");
    expect(result?.context).toContain("Claude is answering out loud itself");
    await flush();
    expect(t.spoken).toEqual(["Done, the issue is created."]);
    expect(session?.informed).toEqual([
      'Claude just told alex, out loud: "Done, the issue is created."',
    ]);
    session?.end("closed");
    await flush();

    expect(t.routed).toEqual(["create an issue about the flaky test"]);
    expect(t.lines).toEqual([
      "heard Hey Varys on This computer, listening…",
      "conversation started on This computer",
      'Varys: "On it."',
      "handing it to Claude…",
      "conversation ended (closed; Varys last spoke 0s ago, the user 0s ago)",
    ]);
    t.microphones.emit("computer", new Int16Array(160));
    expect(t.accepted).toEqual(["computer"]);
  });

  it("has the live voice say Varys's own reply word for word", async () => {
    const t = setup({ route: async () => ({ say: "Okay, told the game." }) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    expect(await t.conversation.sessions[0]?.handOff("tell the game the jump is floaty")).toEqual({
      say: "Okay, told the game.",
    });
    expect(t.spoken).toEqual([]);
  });

  it("stops Claude and what it is saying when the user says stop", async () => {
    let signal: AbortSignal | undefined;
    const states: boolean[] = [];
    const t = setup({
      route: async (words, state) => {
        states.push(state.working);
        if (words === "stop") return { stop: true };
        return {
          answer: (onText, aborted) => {
            signal = aborted;
            onText("I'm opening the pull request. ");
            return new Promise((resolve) => aborted.addEventListener("abort", () => resolve("")));
          },
        };
      },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await session?.handOff("open a pull request");
    expect(await session?.handOff("stop")).toEqual({ say: "Okay, I stopped." });
    await flush();
    expect(states).toEqual([false, true]);
    expect(signal?.aborted).toBe(true);
    expect(t.speeches[0]?.stopped).toBe(true);
    expect(t.lines).toContain("stopped Claude's task, as the user asked");
  });

  it("doesn't let the live voice hear Claude's answer while it plays", async () => {
    let finish = (_text: string) => {};
    const t = setup({
      route: async () => ({
        answer: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await session?.handOff("what's the weather");
    t.setSpeaking(true);
    t.microphones.emit("computer", new Int16Array(160));
    expect(session?.sent).toEqual([]);
    finish("Twelve degrees.");
    await flush();
    t.microphones.emit("computer", new Int16Array(160));
    expect(session?.sent).toHaveLength(1);
  });

  it("shows what was heard with --verbose", async () => {
    const t = setup({ showTranscripts: true });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    t.conversation.sessions[0]?.say({ speaker: "user", text: "hello" });
    t.conversation.sessions[0]?.end("closed");
    await flush();
    expect(t.lines).toContain('This computer heard: "hello"');
  });

  it("chimes on the wake word and times each step with --verbose", async () => {
    let clock = 0;
    const chime = silence(240, 24_000);
    const t = setup({ showTranscripts: true, chime, now: () => clock });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    expect(t.speakers.played[0]).toEqual({ deviceId: "computer", chunks: [chime] });
    const session = t.conversation.sessions[0];
    clock = 1200;
    session?.say({ speaker: "assistant", text: "On it." });
    clock = 2000;
    await session?.handOff("check my calendar");
    await flush();
    expect(t.lines).toContain("+1.2s Varys starts replying");
    expect(t.lines).toContain("+2.0s the user's words, as handed on:\n    check my calendar");
    expect(t.lines).toContain("+2.0s Claude's first words");
  });

  it("starts fresh when asked, after saying so", async () => {
    let fresh = 0;
    const t = setup({ onStartFresh: () => fresh++ });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    expect(await session?.handOff("Okay, clear the cache please.")).toEqual({
      say: "Okay, starting fresh.",
    });
    expect(t.routed).toEqual([]);
    expect(fresh).toBe(0);
    await vi.advanceTimersByTimeAsync(6000);
    expect(fresh).toBe(1);

    t.live.reset?.();
    expect(session?.closed).toBe(true);
  });

  it("closes a quiet conversation, but not while Claude is working", async () => {
    let finishTask = (_answer: string) => {};
    const t = setup({
      route: async () => ({
        answer: () =>
          new Promise<string>((resolve) => {
            finishTask = resolve;
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];

    await session?.handOff("check my calendar");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session?.closed).toBe(false);

    finishTask("You have no meetings today.");
    await flush();
    expect(t.spoken).toEqual(["You have no meetings today."]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(session?.closed).toBe(true);
  });

  it("closes once Varys has said nothing for the idle time", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    t.conversation.sessions[0]?.say({ speaker: "assistant", text: "Anything else?" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.conversation.sessions[0]?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(t.conversation.sessions[0]?.closed).toBe(true);
  });

  it("stays open while the user is still talking, after Varys last spoke", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    t.conversation.sessions[0]?.say({ speaker: "assistant", text: "Okay." });
    await vi.advanceTimersByTimeAsync(25_000);
    t.conversation.sessions[0]?.say({ speaker: "user", text: "and inside the Varys project " });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(t.conversation.sessions[0]?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.conversation.sessions[0]?.closed).toBe(true);
  });

  it("is held open only so long by sound Varys doesn't answer, such as music", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    for (let i = 0; i < 8; i++) {
      t.conversation.sessions[0]?.say({ speaker: "user", text: "baby don't stop now " });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(t.conversation.sessions[0]?.closed).toBe(false);
    for (let i = 0; i < 2; i++) {
      t.conversation.sessions[0]?.say({ speaker: "user", text: "baby don't stop now " });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    // A minute past the quiet time without Varys answering.
    expect(t.conversation.sessions[0]?.closed).toBe(true);
  });

  it("says why a conversation closed and when each side last spoke", async () => {
    const t = setup({ now: () => Date.now() });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    t.conversation.sessions[0]?.say({ speaker: "assistant", text: "Okay." });
    await vi.advanceTimersByTimeAsync(25_000);
    t.conversation.sessions[0]?.say({ speaker: "user", text: "and in the Varys project " });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.lines.at(-1)).toBe(
      "conversation ended (nobody spoke for 30s; Varys last spoke 55s ago, the user 30s ago)",
    );
  });

  it("keeps what was heard and handed on out of the log, in the trace", async () => {
    const traced: string[] = [];
    const t = setup({ trace: (line) => traced.push(line) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "check my calendar" });
    await session?.handOff("check my calendar");
    expect(t.lines.join("\n")).not.toContain("check my calendar");
    expect(traced).toContain('This computer heard: "check my calendar"');
    expect(
      traced.some((line) => /the user's words, as handed on:\n {4}check my calendar$/.test(line)),
    ).toBe(true);
  });

  it("ends a conversation at the time limit even while people keep talking", async () => {
    const t = setup({ maxMs: 60_000 });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    for (let i = 0; i < 4; i++) {
      t.conversation.sessions[0]?.say({ speaker: "user", text: "and another thing " });
      await vi.advanceTimersByTimeAsync(16_000);
    }
    expect(t.conversation.sessions[0]?.closed).toBe(true);
  });

  it("ignores wakes from unwatched devices, during a conversation and while Varys speaks", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("phone");
    t.setSpeaking(true);
    t.wake("computer");
    t.setSpeaking(false);
    t.wake("computer");
    t.wake("computer");
    await flush();
    expect(t.conversation.sessions).toHaveLength(1);
  });

  it("closes conversations when a device goes away or on close", async () => {
    const t = setup();
    const stop = t.live.watch("computer");
    t.live.watch("phone");
    t.wake("computer");
    t.wake("phone");
    await flush();
    stop();
    expect(t.conversation.sessions[0]?.closed).toBe(true);
    t.live.close();
    expect(t.conversation.sessions[1]?.closed).toBe(true);
  });
});
