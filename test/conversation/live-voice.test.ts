import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConductor } from "../../src/conversation/conductor.js";
import type { Routed, TaskRun } from "../../src/conversation/conversation-router.js";
import { createLiveVoice } from "../../src/conversation/live-voice.js";
import type {
  LiveTranscript,
  LiveVoiceParts,
  LiveVoiceSession,
} from "../../src/conversation/live-voice-parts.js";
import { handOffSettleMs } from "../../src/conversation/turn-rules.js";
import type { HandOff, VoiceProfile } from "../../src/core/providers.js";
import type { Speech, SpeechMarks } from "../../src/voice/speech.js";
import { fakeAudioSink, fakeAudioSource, fakeWakeWord, silence } from "../fakes.js";

interface FakeSession extends LiveVoiceSession {
  sent: Int16Array[];
  informed: string[];
  forgotten: number;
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
        informed: [],
        forgotten: 0,
        profile,
        handOff,
        closed: false,
        endReason: undefined,
        ended,
        sendAudio(samples) {
          session.sent.push(samples);
        },
        inform(text) {
          session.informed.push(text);
        },
        forget() {
          session.forgotten += 1;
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
function fakeSpeech(said: string[], marks: () => SpeechMarks = () => ({})): Speech {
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
    marks,
  };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/**
 * The live voice hands the user's words on, and Varys takes them once they have settled.
 * Resolves once Varys has decided what to do with them.
 */
async function handOn(session: FakeSession | undefined, words: string): Promise<void> {
  const decided = session?.handOff(words);
  await vi.advanceTimersByTimeAsync(handOffSettleMs);
  await decided;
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
    const conversation =
      (overrides.conversation as ReturnType<typeof fakeConversation> | undefined) ??
      fakeConversation();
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
      quietMs: 30_000,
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
    // Varys speaks in one voice: the live voice's own audio is never played.
    expect(t.speakers.played).toEqual([]);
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

  it("passes on every utterance it hears, also while the microphone is taken for a lesson", async () => {
    const conductor = createConductor();
    const heard: [string, boolean][] = [];
    let close = true;
    const t = setup({
      conductor,
      ears: () => () => ({ speech: close, levelDb: close ? -10 : -60 }),
      onHeard: (deviceId, utterance) => heard.push([deviceId, utterance.close]),
    });
    t.live.watch("computer");
    const done = conductor.enter("computer", "asking", { mic: "answer" });
    for (let i = 0; i < 10; i++) {
      t.microphones.emit("computer", new Int16Array(1600));
      await vi.advanceTimersByTimeAsync(100);
    }
    close = false;
    for (let i = 0; i < 10; i++) {
      t.microphones.emit("computer", new Int16Array(1600));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(heard).toEqual([["computer", true]]);
    // Nothing went to the wake word or a conversation meanwhile.
    expect(t.accepted).toEqual([]);
    expect(t.conversation.sessions).toEqual([]);
    done();
  });

  it("tells whether what was said was in the user's voice, once it knows it", async () => {
    const voiceOf = (score: number, ready = true) => ({
      ready: () => ready,
      score: () => score,
      threshold: 0.4,
      learn: () => "",
    });
    const said = async (score: number, ready = true) => {
      const t = setup({
        voice: voiceOf(score, ready),
        ears: () => () => ({ speech: true, levelDb: -10 }),
      });
      t.live.watch("computer");
      const since = Date.now();
      // Two seconds of speech, long enough to tell a voice by, then a pause.
      for (let i = 0; i < 20; i++) {
        t.microphones.emit("computer", new Int16Array(1600));
        await vi.advanceTimersByTimeAsync(100);
      }
      return t.live.yourVoice?.("computer", since);
    };
    expect(await said(0.9)).toMatchObject({ you: true });
    expect(await said(0)).toMatchObject({ you: false });
    // Before Varys knows the voice, it can't tell.
    expect(await said(0, false)).toBeUndefined();
    expect(setup().live.yourVoice?.("computer", Date.now())).toBeUndefined();
  });

  it("leaves an agent's message to Varys's one voice, and keeps the live voice quiet after it", async () => {
    const t = setup();
    t.live.watch("computer");
    expect(t.live.say).toBeUndefined();
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    t.live.inform?.("computer", "Claude asks: ready?");
    session?.say({ speaker: "assistant", text: "Claude asks if you're ready." });
    session?.say({ speaker: "user", text: "yes" });
    session?.say({ speaker: "assistant", text: "Okay." });
    await vi.advanceTimersByTimeAsync(4000);
    // Nor is its "Okay." to a "yes" with nothing in it to act on: Varys stays quiet about it.
    expect(t.spoken).toEqual([]);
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
    // Said in Varys's one voice, word for word, not by the live voice.
    expect(t.spoken).toEqual(["Claude wants to save the photo. Allow?"]);
    await flush();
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
    await flush();
    session?.say({ speaker: "user", text: "Testing Varys." });
    await handOn(session, "Testing Varys.");
    session?.say({ speaker: "assistant", text: "Mhm." });
    await flush();
    await handOn(session, "Testing Varys.");
    expect(t.routed).toEqual([]);

    await vi.advanceTimersByTimeAsync(9000);
    await handOn(session, "Check my email.");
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
    expect(t.spoken).toEqual([]);
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.spoken).toEqual(["Allow?"]);
    session?.say({ speaker: "user", text: "yes" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(answer).toBe("yes");

    // A voice that hears words rather than the microphone hears the answer the usual way.
    if (session !== undefined) session.hear = () => {};
    expect(t.live.ask?.("computer", "Still there?", new AbortController().signal)).toBeUndefined();
  });

  it("passes on what the user asks while an agent's question waits for Varys to finish", async () => {
    const conductor = createConductor();
    const t = setup({ conductor });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    // A chat's news is playing: the agent's question waits for it to end.
    t.setSpeaking(true);
    let answer: string | undefined;
    void t.live.ask?.("computer", "Allow?", new AbortController().signal)?.then((text) => {
      answer = text;
    });
    expect(conductor.state("computer")).not.toBe("asking");
    // Said before the question was asked: no answer to it, but a request of its own.
    session?.say({ speaker: "user", text: "Check my email." });
    await handOn(session, "Check my email.");
    expect(t.routed).toEqual(["Check my email."]);
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.spoken).toContain("Allow?");
    expect(conductor.state("computer")).toBe("asking");
    session?.say({ speaker: "user", text: "yes" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(answer).toBe("yes");
    expect(t.routed).toEqual(["Check my email."]);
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
    await handOn(session, "Check my email.");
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

  it("has Claude answer out loud while the live voice keeps quiet", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];

    session?.say({ speaker: "user", text: "create an issue " });
    session?.say({ speaker: "user", text: "about the flaky test" });
    session?.say({ speaker: "assistant", text: "On it." });
    await handOn(session, "create an issue about the flaky test");
    await flush();
    // One voice says the live voice's words and Claude's answer, one after the other.
    expect(t.spoken).toEqual(["On it.", "Done, the issue is created."]);
    // Told what Claude said, the live voice said it again: it isn't told any more.
    expect(session?.informed).toEqual([]);
    session?.end("closed");
    await flush();

    expect(t.routed).toEqual(["create an issue about the flaky test"]);
    expect(t.lines).toEqual([
      "heard Hey Varys on This computer, listening…",
      "conversation started on This computer",
      "handing it to the agent…",
      "conversation ended (closed; Varys last spoke 0s ago, the user 0s ago)",
    ]);
    t.microphones.emit("computer", new Int16Array(160));
    expect(t.accepted).toEqual(["computer"]);
  });

  it("keeps the live voice from repeating Claude's answer until the user speaks again", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];

    session?.say({ speaker: "user", text: "what chats are open?" });
    await handOn(session, "what chats are open?");
    await flush();
    expect(t.spoken).toEqual(["Done, the issue is created."]);

    // As on the Mac: some seconds after Claude's answer, the live voice says it again.
    session?.say({ speaker: "assistant", text: "Claude says the issue is created." });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.spoken).toEqual(["Done, the issue is created."]);

    // Its reply to the user's "thanks" isn't said either: the answers are Claude's.
    session?.say({ speaker: "user", text: "thanks" });
    session?.say({ speaker: "assistant", text: "You're welcome." });
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.spoken).toEqual(["Done, the issue is created."]);
  });

  it("says Varys's own reply word for word, in its one voice", async () => {
    const t = setup({ route: async () => ({ say: "Okay, told the game." }) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    await handOn(t.conversation.sessions[0], "tell the game the jump is floaty");
    expect(t.spoken).toEqual(["Okay, told the game."]);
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
    await handOn(session, "open a pull request");
    await handOn(session, "stop");
    await flush();
    expect(t.spoken).toContain("Okay, I stopped.");
    // "Stop" is Varys's own to act on: only the request went on.
    expect(states).toEqual([false]);
    expect(signal?.aborted).toBe(true);
    expect(t.speeches[0]?.stopped).toBe(true);
    expect(t.lines).toContain("stopped the agent's task, as the user asked");
  });

  it("stops Claude when the live voice only says it stops and never hands 'stop' on", async () => {
    let signal: AbortSignal | undefined;
    const t = setup({
      route: async () => ({
        answer: (_onText, aborted) => {
          signal = aborted;
          return new Promise((resolve) => aborted.addEventListener("abort", () => resolve("")));
        },
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "check who made the slides");
    session?.say({ speaker: "user", text: "Stop." });
    session?.say({ speaker: "assistant", text: "Okay. Stopping." });
    await vi.advanceTimersByTimeAsync(6000);
    expect(signal?.aborted).toBe(true);
    expect(t.lines).toContain("stopped the agent's task, as the user asked");
    // Once for the request Varys passed on, once for "Stop.".
    expect(session?.forgotten).toBe(2);
  });

  it("says Claude's first words once after the user says 'wait' while they waited for the user", async () => {
    let write = (_text: string) => {};
    const t = setup({
      route: async () => ({
        answer: (onText) => {
          write = onText;
          return new Promise<string>(() => {});
        },
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Check the build and the tests.");
    // The user starts saying "wait"; Claude's first words come meanwhile and wait for them.
    session?.say({ speaker: "user", text: "Wait." });
    write("First the build. ");
    await handOn(session, "Wait.");
    await flush();
    expect(t.speeches.at(-1)?.said()).toBe("First the build. ");
  });

  it("holds short bits said while Claude works, and passes them on together once it is done", async () => {
    const ran: string[] = [];
    let finish = (_text: string) => {};
    const t = setup({
      route: async (words) => ({
        answer: () => {
          ran.push(words);
          return ran.length === 1
            ? new Promise((resolve) => {
                finish = resolve;
              })
            : Promise.resolve("Got it, 120ft Factory.");
        },
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "find the internship and draft answers");
    await handOn(session, "It's called like");
    await handOn(session, "Yeah.");
    await handOn(session, "120ft Factory.");
    expect(ran).toEqual(["find the internship and draft answers"]);
    finish("Found it.");
    await flush();
    await flush();
    // One more turn with what was added, not one per bit; "yeah" was only an acknowledgement.
    expect(ran).toEqual([
      "find the internship and draft answers",
      "It's called like 120ft Factory.",
    ]);
    expect(t.spoken).toEqual(["Found it.", "Got it, 120ft Factory."]);
  });

  it("lets go of what the user added while Claude worked once they stop it", async () => {
    const t = setup({
      route: async (words) => {
        t.routed.push(words);
        return {
          answer: (_onText, signal) =>
            new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve(""))),
        };
      },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Find the file with my notes.");
    // A short bit while Claude works is kept until it is done.
    await handOn(session, "it's called ideas");
    await handOn(session, "Stop.");
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.spoken).toEqual(["Okay, I stopped."]);
    // The request is stopped, and what was added to it starts no run of its own.
    expect(t.routed).toEqual(["Find the file with my notes.", "it's called ideas"]);
  });

  it("lets 'yeah' after an answer go by, but takes 'yes' to Claude's question", async () => {
    const ran: string[] = [];
    const t = setup({
      route: async (words) => ({
        answer: async () => {
          ran.push(words);
          return words === "draft the email" ? "Should I send it?" : "Sent.";
        },
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "what's the weather");
    await flush();
    await handOn(session, "yeah");
    await handOn(session, "draft the email");
    await flush();
    await handOn(session, "yes");
    await flush();
    expect(ran).toEqual(["what's the weather", "draft the email", "yes"]);
  });

  it("takes a correction of Claude's answer that the live voice let go by", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "what iPhone is this");
    await flush();
    session?.say({ speaker: "user", text: "It's actually iPhone 18 Pro, with the new red" });
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.routed).toEqual([
      "what iPhone is this",
      "It's actually iPhone 18 Pro, with the new red",
    ]);
  });

  it("takes words said to Varys by name that the live voice only answered with 'Yes.'", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "Varys" });
    session?.say({ speaker: "assistant", text: "Yes." });
    await vi.advanceTimersByTimeAsync(6000);
    // Only called by name: the live voice's "Yes." lets the user know Varys listens.
    expect(t.routed).toEqual([]);
    expect(t.spoken).toEqual(["Yes."]);
    session?.say({ speaker: "user", text: "the new iPhone is red, Varys" });
    session?.say({ speaker: "assistant", text: "Yes." });
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.routed).toEqual(["the new iPhone is red, Varys"]);
  });

  it("lets go of words handed on that weren't said close to the device, like a TV", async () => {
    let close = false;
    const t = setup({ ears: () => () => ({ speech: close, levelDb: close ? -10 : -60 }) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "and in other news tonight" });
    t.microphones.emit("computer", new Int16Array(1600));
    await handOn(session, "and in other news tonight");
    expect(t.routed).toEqual([]);

    await vi.advanceTimersByTimeAsync(5000);
    close = true;
    session?.say({ speaker: "user", text: "what's the weather" });
    t.microphones.emit("computer", new Int16Array(1600));
    close = false;
    void session?.handOff("what's the weather");
    // Passed on once the microphone has heard the user stop.
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.routed).toEqual(["what's the weather"]);
  });

  it("has the live voice forget words Varys stayed quiet about, so they don't join the next request", async () => {
    const t = setup({ ears: () => () => ({ speech: false, levelDb: -60 }) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    // A TV across the room, which the live voice neither answers nor hands on.
    session?.say({ speaker: "user", text: "the Republicans are going to lose" });
    t.microphones.emit("computer", new Int16Array(1600));
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.routed).toEqual([]);
    expect(session?.forgotten).toBe(1);
  });

  it("turns itself down the moment the user talks over it, and back up if they don't stop it", async () => {
    let close = false;
    let speaking = true;
    const ducks: boolean[] = [];
    const t = setup({
      ears: () => () => ({ speech: close, levelDb: close ? -10 : -60 }),
      speaking: { isSpeaking: () => speaking, duck: (_id, ducked) => ducks.push(ducked) },
    });
    t.live.watch("computer");
    const piece = async () => {
      t.microphones.emit("computer", new Int16Array(1600));
      await vi.advanceTimersByTimeAsync(100);
    };
    // Quiet room while Varys talks: nothing changes.
    for (let i = 0; i < 5; i++) await piece();
    expect(ducks).toEqual([]);

    // A cough is too short; speech isn't.
    close = true;
    await piece();
    await piece();
    expect(ducks).toEqual([]);
    await piece();
    expect(ducks).toEqual([true]);

    // "Okay": the user goes quiet, and Varys comes back up once it's clear they're done.
    close = false;
    for (let i = 0; i < 10; i++) await piece();
    expect(ducks).toEqual([true]);
    for (let i = 0; i < 6; i++) await piece();
    expect(ducks).toEqual([true, false]);

    // Stopped by what the user said: it's back to normal for what it says next.
    close = true;
    for (let i = 0; i < 3; i++) await piece();
    expect(ducks).toEqual([true, false, true]);
    speaking = false;
    await piece();
    expect(ducks).toEqual([true, false, true, false]);
  });

  it("turns the room's music down on Hey Varys, and back up once the user is done", async () => {
    const quieter: boolean[] = [];
    const t = setup({
      ears: () => () => ({ speech: false, levelDb: -60 }),
      speaking: { isSpeaking: () => false, quieter: (_id, on) => quieter.push(on) },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    expect(quieter).toEqual([true]);
    for (let i = 0; i < 49; i++) {
      t.microphones.emit("computer", new Int16Array(1600));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(quieter).toEqual([true]);
    t.microphones.emit("computer", new Int16Array(1600));
    await vi.advanceTimersByTimeAsync(200);
    t.microphones.emit("computer", new Int16Array(1600));
    expect(quieter).toEqual([true, false]);
  });

  it("passes on what the live voice promised to do and never handed on", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "play Last Christmas" });
    session?.say({ speaker: "assistant", text: "Okay, getting that on." });
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.routed).toEqual([]);

    await vi.advanceTimersByTimeAsync(1500);
    expect(t.routed).toEqual(["play Last Christmas"]);
    expect(session?.forgotten).toBe(1);

    // The live voice got to it after all: once is enough.
    await handOn(session, "play Last Christmas");
    expect(t.routed).toEqual(["play Last Christmas"]);
  });

  it("leaves it to the live voice when its hand-off follows its promise", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "play Last Christmas" });
    session?.say({ speaker: "assistant", text: "On it." });
    await handOn(session, "play Last Christmas");
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.routed).toEqual(["play Last Christmas"]);
  });

  it("promises nothing with small talk or a question", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "good morning" });
    session?.say({ speaker: "assistant", text: "Morning! How are you?" });
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.routed).toEqual([]);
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
    await handOn(session, "what's the weather");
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
    const told = session?.handOff("check my calendar");
    // Varys takes the words once they have settled.
    clock += handOffSettleMs;
    await vi.advanceTimersByTimeAsync(handOffSettleMs);
    await told;
    expect(t.lines).toContain("+1.2s Varys starts replying");
    expect(t.lines).toContain("+2.0s the user's words, as handed on:\n    check my calendar");
    expect(t.lines).toContain("+2.2s the agent's first words");
  });

  it("traces when each step of a reply came after the user stopped talking", async () => {
    let clock = 0;
    const spoken: string[] = [];
    const t = setup({
      showTranscripts: true,
      now: () => clock,
      startSpeech: () => fakeSpeech(spoken, () => ({ text: 1600, sentence: 1800, audio: 2300 })),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    clock = 1000;
    session?.say({ speaker: "user", text: "Check my calendar." });
    clock = 1600;
    session?.say({ speaker: "assistant", text: "One moment." });
    await handOn(session, "Check my calendar.");
    session?.end("closed");
    await flush();
    expect(t.lines).toContain(
      "timing of the live voice's reply, from when the user stopped: words +0.6s, sentence ready +0.8s, sound +1.3s",
    );
  });

  it("says it is working when Claude works a while, until its own words come", async () => {
    let clock = 0;
    const t = setup({
      now: () => clock,
      route: async () => ({
        answer: async (onText) => {
          await new Promise((resolve) => setTimeout(resolve, 7000));
          onText("You have two new emails.");
          return "You have two new emails.";
        },
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const told = t.conversation.sessions[0]?.handOff("any new email?");
    // Varys takes the words once they have settled, and hands them to Claude.
    clock = handOffSettleMs;
    await vi.advanceTimersByTimeAsync(handOffSettleMs);
    await told;
    // Without a working sound, words say that the work takes a while.
    for (let at = 500; at <= 4500; at += 500) {
      clock = handOffSettleMs + at;
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(t.spoken).toEqual([]);
    for (let at = 5000; at <= 8000; at += 500) {
      clock = handOffSettleMs + at;
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(t.spoken).toEqual(["Working on it.", "You have two new emails."]);
  });

  it("says one filler at most: nothing while Claude works once the live voice said 'On it.'", async () => {
    let clock = 0;
    const t = setup({
      now: () => clock,
      route: async () => ({
        answer: async (onText) => {
          await new Promise((resolve) => setTimeout(resolve, 7000));
          onText("You have two new emails.");
          return "You have two new emails.";
        },
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "any new email?" });
    session?.say({ speaker: "assistant", text: "On it." });
    const told = session?.handOff("any new email?");
    // Varys takes the words once they have settled.
    clock = handOffSettleMs;
    await vi.advanceTimersByTimeAsync(handOffSettleMs);
    await told;
    for (let at = 500; at <= 9000; at += 500) {
      clock = at;
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(t.spoken).not.toContain("Working on it.");
    expect(t.spoken).toContain("You have two new emails.");
  });

  it("drops the live voice's 'On it.' that hasn't played once Claude's answer is ready", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "create the issue" });
    session?.say({ speaker: "assistant", text: "On it." });
    await handOn(session, "create the issue");
    await flush();
    const onIt = t.speeches.find((speech) => speech.said() === "On it.");
    expect(onIt?.stopped).toBe(true);
    expect(t.spoken).toContain("Done, the issue is created.");
  });

  it("holds the live voice's reply while the user still talks, and drops a filler if they go on", async () => {
    let close = true;
    const t = setup({ ears: () => () => ({ speech: close, levelDb: close ? -10 : -60 }) });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    const piece = async () => {
      t.microphones.emit("computer", new Int16Array(1600));
      await vi.advanceTimersByTimeAsync(100);
    };
    // The live voice answers a pause in the middle of a thought.
    await piece();
    session?.say({ speaker: "user", text: "can you check the" });
    session?.say({ speaker: "assistant", text: "Checking that." });
    close = false;
    for (let i = 0; i < 5; i++) await piece();
    expect(t.speeches).toEqual([]);
    // The user goes on: the filler was never said.
    close = true;
    for (let i = 0; i < 5; i++) await piece();
    session?.say({ speaker: "user", text: " deployment logs" });
    close = false;
    for (let i = 0; i < 20; i++) await piece();
    expect(t.speeches.map((speech) => speech.said())).not.toContain("Checking that.");

    // Once the user has stopped, the whole thought goes to Claude, which gives the answer.
    for (let i = 0; i < 10; i++) await piece();
    expect(t.routed).toEqual(["can you check the deployment logs"]);
    session?.say({ speaker: "assistant", text: "The logs look clean." });
    for (let i = 0; i < 20; i++) await piece();
    expect(t.speeches.map((speech) => speech.said())).not.toContain("The logs look clean.");
  });

  it("starts fresh when asked, after saying so", async () => {
    let fresh = 0;
    const t = setup({ onStartFresh: () => fresh++ });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Okay, clear the cache please.");
    expect(t.spoken).toEqual(["Okay, starting fresh."]);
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

    await handOn(session, "check my calendar");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session?.closed).toBe(false);

    finishTask("You have no meetings today.");
    await flush();
    expect(t.spoken).toEqual(["Working on it.", "You have no meetings today."]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(session?.closed).toBe(true);
  });

  it("hears the user out when they go on while Varys says goodbye", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "Thanks, bye." });
    await handOn(session, "Thanks, bye.");
    expect(t.spoken).toEqual(["Okay, talk soon."]);
    // "Okay, talk soon." plays for 1.5 s, and the user changes their mind while it does.
    t.setSpeaking(true);
    await vi.advanceTimersByTimeAsync(1000);
    session?.say({ speaker: "user", text: "Oh, actually, one more thing, " });
    await vi.advanceTimersByTimeAsync(500);
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(500);
    session?.say({ speaker: "user", text: "can you check the build?" });
    await vi.advanceTimersByTimeAsync(500);
    expect(session?.closed).toBe(false);
    await handOn(session, "Oh, actually, one more thing, can you check the build?");
    await flush();
    expect(t.routed).toEqual(["Oh, actually, one more thing, can you check the build?"]);
    expect(session?.closed).toBe(false);
  });

  it("still closes after goodbye once what the user says over it comes to nothing", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    session?.say({ speaker: "user", text: "Thanks, bye." });
    await handOn(session, "Thanks, bye.");
    t.setSpeaking(true);
    await vi.advanceTimersByTimeAsync(1000);
    session?.say({ speaker: "user", text: "Mm." });
    t.setSpeaking(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(session?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(session?.closed).toBe(true);
    expect(t.routed).toEqual([]);
    expect(t.lines.at(-1)).toContain("conversation ended (the user said goodbye");
  });

  it("closes once nothing was said for the idle time, whatever the live voice says to itself", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    // Not said out loud, so it doesn't keep the conversation open.
    t.conversation.sessions[0]?.say({ speaker: "assistant", text: "Anything else?" });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(t.conversation.sessions[0]?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.conversation.sessions[0]?.closed).toBe(true);
  });

  it("waits for Claude's work at the time limit, then closes at the next pause", async () => {
    let finish = (_text: string) => {};
    const t = setup({
      maxMs: 60_000,
      quietMs: 120_000,
      route: async () => ({
        answer: () =>
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "open X and scroll");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session?.closed).toBe(false);

    finish("Here's what's new on X.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.spoken).toEqual(["Working on it.", "Here's what's new on X."]);
    expect(session?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(session?.closed).toBe(true);
    expect(t.lines.at(-1)).toContain("it went quiet for 30s after the 1 minute mark");
  });

  it("keeps a lively conversation open past the time limit, until the next pause", async () => {
    const t = setup({ maxMs: 60_000, quietMs: 120_000 });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    for (let i = 0; i < 8; i++) {
      session?.say({ speaker: "user", text: "and what about tomorrow " });
      await vi.advanceTimersByTimeAsync(2_000);
      session?.say({ speaker: "assistant", text: "Sunny all day." });
      await vi.advanceTimersByTimeAsync(18_000);
    }
    // Past the limit, quiet for 18 seconds: still open.
    expect(session?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(session?.closed).toBe(true);
  });

  it("gives the user the usual time to answer a question Claude asked past the time limit", async () => {
    const t = setup({
      maxMs: 60_000,
      quietMs: 120_000,
      route: async () => ({ answer: async () => "Should I ask it which PRs are left?" }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await vi.advanceTimersByTimeAsync(59_000);
    await handOn(session, "which PRs are left");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.spoken).toEqual(["Should I ask it which PRs are left?"]);
    expect(session?.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(session?.closed).toBe(true);
  });

  it("ends even a lively conversation at the hard limit", async () => {
    const t = setup({ maxMs: 60_000, hardMaxMs: 120_000, quietMs: 120_000 });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    for (let i = 0; i < 7; i++) {
      session?.say({ speaker: "user", text: "what about another thing? " });
      await vi.advanceTimersByTimeAsync(2_000);
      session?.say({ speaker: "assistant", text: "Sure." });
      await vi.advanceTimersByTimeAsync(18_000);
    }
    expect(session?.closed).toBe(true);
    expect(t.lines.at(-1)).toContain("it reached the 2 minute limit");
  });

  it("stops work that outlasts the time limit by too much, and says so", async () => {
    const t = setup({
      maxMs: 60_000,
      hardMaxMs: 60_000,
      route: async () => ({ answer: () => new Promise<string>(() => {}) }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "open X and scroll");
    await vi.advanceTimersByTimeAsync(60_000 + 5 * 60_000);
    expect(t.spoken).toEqual(["Working on it.", "Sorry, that took too long, so I stopped it."]);
    expect(session?.closed).toBe(true);
  });

  it("stays open while the user is still talking, after Varys last spoke", async () => {
    const t = setup();
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    t.conversation.sessions[0]?.say({ speaker: "assistant", text: "Okay." });
    await vi.advanceTimersByTimeAsync(25_000);
    t.conversation.sessions[0]?.say({ speaker: "user", text: "and inside the game project " });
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

  it("stays open over moves on the screen Claude makes without a word", async () => {
    const silently = (acted: boolean) => {
      let movedAt = Number.NEGATIVE_INFINITY;
      const t = setup({
        route: async () => ({
          answer: async () => {
            movedAt = Date.now();
            return "";
          },
        }),
        ...(acted ? { actedSince: (since: number) => movedAt >= since } : {}),
      });
      t.live.watch("computer");
      t.wake("computer");
      return t;
    };
    for (const acted of [true, false]) {
      const t = silently(acted);
      await flush();
      const session = t.conversation.sessions[0];
      // "Scroll down", every 20 seconds for two minutes, each moving the screen and saying nothing.
      for (let i = 0; i < 6; i++) {
        session?.say({ speaker: "user", text: "scroll down " });
        await handOn(session, "scroll down");
        await vi.advanceTimersByTimeAsync(20_000);
      }
      expect(session?.closed).toBe(!acted);
      expect(t.spoken).toEqual([]);
      t.live.close();
    }
  });

  it("says why a conversation closed and when each side last spoke", async () => {
    const t = setup({ now: () => Date.now() });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    await handOn(t.conversation.sessions[0], "check my calendar");
    await flush();
    await vi.advanceTimersByTimeAsync(25_000);
    t.conversation.sessions[0]?.say({ speaker: "user", text: "and in the game project " });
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
    await handOn(session, "check my calendar");
    expect(t.lines.join("\n")).not.toContain("check my calendar");
    expect(traced).toContain('This computer heard: "check my calendar"');
    expect(
      traced.some((line) => /the user's words, as handed on:\n {4}check my calendar$/.test(line)),
    ).toBe(true);
  });

  it("ends a conversation soon after the time limit while sound Varys doesn't answer goes on", async () => {
    const t = setup({ maxMs: 60_000, quietMs: 120_000 });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    for (let i = 0; i < 7; i++) {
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

  it("logs a step that fails in acting on what the user said, and carries on", async () => {
    let gone = false;
    const t = setup({
      watching: {
        active: () => !gone,
        end: () => {
          gone = true;
          throw new Error("the watch went away");
        },
        note: () => 1,
      },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    // The hand-off is decided rather than left waiting.
    await handOn(session, "I'm done.");
    expect(t.lines).toContain("acting on what the user said failed: the watch went away");
    // The conversation goes on: the next request is passed on as usual.
    await handOn(session, "What's the time?");
    expect(t.routed).toEqual(["What's the time?"]);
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

  it("starts no Claude run for words whose route comes back after the conversation closed", async () => {
    const conductor = createConductor();
    let routedBack: (routed: Routed) => void = () => {};
    let ran = false;
    const t = setup({
      conductor,
      route: () =>
        new Promise<Routed>((resolve) => {
          routedBack = resolve;
        }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    // The words are taken; where they go is still being worked out as Varys stops.
    void t.conversation.sessions[0]?.handOff("What's the weather?");
    await vi.advanceTimersByTimeAsync(handOffSettleMs);
    t.live.close();
    await flush();
    routedBack({
      answer: async (onText) => {
        ran = true;
        onText("Sunny.");
        return "Sunny.";
      },
    });
    await flush();
    expect(ran).toBe(false);
    expect(t.spoken).toEqual([]);
    expect(conductor.state("computer")).toBe("idle");
  });

  it("keeps what the user goes on to say while their change of mind is on its way", async () => {
    const waiting = new Map<string, (routed: Routed) => void>();
    const ran: string[] = [];
    const runs = (words: string): Routed => ({
      answer: (_onText, aborted) => {
        ran.push(words);
        return new Promise((resolve) => aborted.addEventListener("abort", () => resolve("")));
      },
    });
    const t = setup({
      route: (words) => {
        t.routed.push(words);
        if (t.routed.length === 1) return Promise.resolve(runs(words));
        return new Promise<Routed>((resolve) => waiting.set(words, resolve));
      },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Open a PR for the login fix.");
    expect(ran).toEqual(["Open a PR for the login fix."]);
    // The user changes their mind, and goes on in a second breath while both are on their way.
    const changed = "Actually, don't open a PR, just push the branch to the staging remote.";
    const more = "And then tell Sam on the team chat that it is up for review.";
    void session?.handOff(changed);
    await vi.advanceTimersByTimeAsync(handOffSettleMs);
    void session?.handOff(more);
    await vi.advanceTimersByTimeAsync(handOffSettleMs);
    expect(t.routed).toEqual(["Open a PR for the login fix.", changed, more]);
    waiting.get(changed)?.(runs(changed));
    await flush();
    expect(t.lines).toContain("stopped the agent's task, as the user changed their mind");
    waiting.get(more)?.(runs(more));
    await flush();
    // Only "stop" takes back words on their way; a change of mind replaced the earlier request.
    expect(t.lines).not.toContain(`didn't hand "${more}" to the agent: the user stopped it first`);
  });

  it("starts no Claude run for a request the user stopped while it was still on its way", async () => {
    let routedBack: (routed: Routed) => void = () => {};
    let ran = false;
    const t = setup({
      route: (words, state) => {
        t.routed.push(words);
        if (words === "Open a PR in the game.") {
          return new Promise<Routed>((resolve) => {
            routedBack = resolve;
          });
        }
        return Promise.resolve(state.working ? { stop: true } : { say: "" });
      },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    void session?.handOff("Open a PR in the game.");
    await vi.advanceTimersByTimeAsync(500);
    // The user takes it back while Varys still works out where it goes.
    await handOn(session, "Stop.");
    expect(t.spoken).toEqual(["Okay, I stopped."]);
    routedBack({
      answer: async (onText) => {
        ran = true;
        onText("Opening the PR.");
        return "Opening the PR.";
      },
    });
    await flush();
    expect(ran).toBe(false);
    expect(t.routed).toEqual(["Open a PR in the game."]);
    expect(t.lines).toContain(
      `didn't hand "Open a PR in the game." to the agent: the user stopped it first`,
    );
  });

  it("runs no timer of its own once it has ended", async () => {
    let finish: (text: string) => void = () => {};
    const t = setup({
      route: async () => ({
        answer: () =>
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Check the build.");
    await flush();
    // The live voice goes away while Claude works; Claude's run ends a moment later.
    session?.end("connection_lost");
    await flush();
    finish("");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Nothing closed it a second time, or gave it another reason.
    expect(session?.closed).toBe(false);
    expect(t.lines.filter((line) => line.startsWith("conversation ended"))).toEqual([
      expect.stringContaining("connection_lost"),
    ]);
  });

  it("still says Claude's answer when the live voice's connection drops while it works", async () => {
    let finish: (text: string) => void = () => {};
    let aborted = false;
    const t = setup({
      route: async () => ({
        answer: (onText, signal) =>
          new Promise<string>((resolve) => {
            finish = (text) => {
              onText(text);
              resolve(text);
            };
            signal.addEventListener("abort", () => {
              aborted = true;
              resolve("");
            });
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Find the cheapest flight to Lisbon next Friday.");
    await flush();
    // The live voice's socket drops, e.g. a Wi-Fi blip, while Claude still searches.
    session?.end("connection_lost");
    await flush();
    finish("The cheapest is TAP at 89 euros.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(aborted).toBe(false);
    expect(t.spoken).toEqual(["The cheapest is TAP at 89 euros."]);
  });

  it("hears Hey Varys again when the live voice's connection drops while Claude works", async () => {
    const conductor = createConductor();
    let finish: (text: string) => void = () => {};
    const t = setup({
      conductor,
      route: async () => ({
        answer: (onText) =>
          new Promise<string>((resolve) => {
            finish = (text) => {
              onText(text);
              resolve(text);
            };
          }),
      }),
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    const session = t.conversation.sessions[0];
    await handOn(session, "Find the cheapest flight to Lisbon next Friday.");
    expect(conductor.state("computer")).toBe("working");
    session?.end("connection_lost");
    await vi.advanceTimersByTimeAsync(1000);
    expect(conductor.state("computer")).toBe("idle");
    // Claude still works, and the user doesn't have to wait for it to talk to Varys.
    t.wake("computer");
    await flush();
    expect(t.conversation.sessions).toHaveLength(2);
    finish("The cheapest is TAP at 89 euros.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.spoken).toContain("The cheapest is TAP at 89 euros.");
  });

  it("says why it can't hear the user when the live voice can't connect", async () => {
    const reasons: string[] = [];
    const t = setup({
      voiceDown: async (reason) => {
        reasons.push(reason);
        return reason === "could_not_connect"
          ? "I can't hear you: I can't reach OpenAI."
          : undefined;
      },
    });
    t.live.watch("computer");
    t.wake("computer");
    await flush();
    t.conversation.sessions[0]?.end("could_not_connect");
    await flush();
    expect(reasons).toEqual(["could_not_connect"]);
    expect(t.spoken).toEqual(["I can't hear you: I can't reach OpenAI."]);

    // An ending that needs no word says nothing.
    t.wake("computer");
    await flush();
    t.conversation.sessions[1]?.end("closed");
    await flush();
    expect(reasons).toEqual(["could_not_connect", "closed"]);
    expect(t.spoken).toHaveLength(1);
  });

  it("says nothing about the live voice when Varys closed the conversation itself", async () => {
    const reasons: string[] = [];
    const t = setup({
      voiceDown: async (reason) => {
        reasons.push(reason);
        return "I can't hear you.";
      },
    });
    const stop = t.live.watch("computer");
    t.wake("computer");
    await flush();
    stop();
    await flush();
    expect(reasons).toEqual([]);
    expect(t.spoken).toEqual([]);
  });
});
