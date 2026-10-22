import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConductor } from "../../src/cli/conductor.js";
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
import type { Delegate, VoiceProfile } from "../../src/core/providers.js";

interface FakeSession extends LiveVoiceSession {
  sent: Int16Array[];
  told: string[];
  profile: VoiceProfile;
  delegate: Delegate;
  say(update: LiveTranscript): void;
  end(reason: string): void;
  closed: boolean;
}

function fakeConversation() {
  const sessions: FakeSession[] = [];
  return {
    sessions,
    start(profile: VoiceProfile, delegate: Delegate): LiveVoiceSession {
      const handlers = new Set<(update: LiveTranscript) => void>();
      let resolve = () => {};
      const ended = new Promise<void>((done) => {
        resolve = done;
      });
      const session: FakeSession = {
        sent: [],
        told: [],
        profile,
        delegate,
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

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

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
    const delegated: string[] = [];
    let speaking = false;
    const live = createLiveVoice({
      microphones,
      speakers,
      speaking: { isSpeaking: () => speaking },
      wakeWord,
      conversation,
      profile: () => ({ userName: "alex", digest: "- 08:30 someone came in" }),
      delegate: async (task) => {
        delegated.push(task);
        return "Done, the issue is created.";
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
      delegated,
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

  it("doesn't hand an answer to the agent as a new task", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    void t.live.ask?.("computer", "What are you working on?", new AbortController().signal);
    session?.say({ speaker: "assistant", text: "What are you working on?" });
    session?.say({ speaker: "user", text: "Testing Varys." });
    expect(await session?.delegate("Testing Varys.")).toContain("already has it");
    session?.say({ speaker: "assistant", text: "Mhm." });
    await flush();
    expect(await session?.delegate("Testing Varys.")).toContain("already has it");
    expect(t.delegated).toEqual([]);

    await vi.advanceTimersByTimeAsync(9000);
    await session?.delegate("Check my email.");
    expect(t.delegated).toHaveLength(1);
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
      delegate: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    expect(conductor.state("computer")).toBe("talking");
    const session = t.conversation.sessions[0];
    const task = session?.delegate("Check my email.");
    expect(conductor.state("computer")).toBe("working");
    finish("No new email.");
    await task;
    expect(conductor.state("computer")).toBe("talking");
    void t.live.ask?.("computer", "Allow?", new AbortController().signal);
    expect(conductor.state("computer")).toBe("asking");
    session?.end("closed");
    await flush();
    // The answer may still be passed on for a moment after the conversation ends.
    await vi.advanceTimersByTimeAsync(8000);
    expect(conductor.state("computer")).toBe("idle");
  });

  it("hands tasks to the agent and logs what Varys says, not what was heard", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];

    session?.say({ speaker: "user", text: "create an issue " });
    session?.say({ speaker: "user", text: "about the flaky test" });
    session?.say({ speaker: "assistant", text: "On it." });
    expect(await session?.delegate("create an issue about the flaky test")).toBe(
      "Done, the issue is created.",
    );
    session?.end("closed");
    await flush();

    expect(t.delegated).toEqual(["create an issue about the flaky test"]);
    expect(t.lines).toEqual([
      "heard Hey Varys on This computer, listening…",
      "conversation started on This computer",
      'Varys: "On it."',
      "handing a task to the agent…",
      "conversation ended (closed; Varys last spoke 0s ago, the user 0s ago)",
    ]);
    t.microphones.emit("computer", new Int16Array(160));
    expect(t.accepted).toEqual(["computer"]);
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
    const task = session?.delegate("check my calendar");
    clock = 9500;
    await task;
    expect(t.lines).toContain("+1.2s Varys starts replying");
    expect(t.lines).toContain("+2.0s handing a task to the agent…");
    expect(t.lines).toContain(
      "+9.5s the agent answered, for the live model to say:\n    Done, the issue is created.",
    );
  });

  it("starts fresh when asked, after saying so", async () => {
    let fresh = 0;
    const t = setup({ onStartFresh: () => fresh++ });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "Okay, clear the cache please." });
    session?.say({ speaker: "assistant", text: "Sure." });
    expect(session?.told).toEqual(["Starting fresh. Say only: Okay, starting fresh."]);
    expect(fresh).toBe(0);
    await vi.advanceTimersByTimeAsync(6000);
    expect(fresh).toBe(1);

    t.live.reset?.();
    expect(session?.closed).toBe(true);
  });

  it("closes a quiet conversation, but not while the agent is working", async () => {
    let finishTask = (_answer: string) => {};
    const t = setup({
      delegate: () =>
        new Promise<string>((resolve) => {
          finishTask = resolve;
        }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];

    const task = session?.delegate("check my calendar");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session?.closed).toBe(false);

    finishTask("You have no meetings today.");
    expect(await task).toBe("You have no meetings today.");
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

  it("keeps what was heard and what the agent was asked out of the log, in the trace", async () => {
    const traced: string[] = [];
    const t = setup({ trace: (line) => traced.push(line) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "check my calendar" });
    await session?.delegate("check my calendar");
    expect(t.lines.join("\n")).not.toContain("check my calendar");
    expect(traced).toContain('This computer heard: "check my calendar"');
    expect(
      traced.some((line) =>
        /the task, as the live model handed it over:\n {4}check my calendar$/.test(line),
      ),
    ).toBe(true);
    expect(
      traced.some((line) =>
        line.endsWith("for the live model to say:\n    Done, the issue is created."),
      ),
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
