import { describe, expect, it } from "vitest";
import { withLiveVoiceFallback } from "../../src/app/live-voice-fallback.js";
import type { LiveTranscript, LiveVoiceSession } from "../../src/conversation/live-voice-parts.js";
import type { HandOff, VoiceProfile } from "../../src/core/providers.js";

interface FakeSession extends LiveVoiceSession {
  audio: number;
  closed: boolean;
  say(update: LiveTranscript): void;
  end(reason: string): void;
}

function fakeVoice(options: { hears?: boolean } = {}) {
  const sessions: FakeSession[] = [];
  return {
    sessions,
    start(_profile: VoiceProfile, _handOff: HandOff, _deviceId: string): LiveVoiceSession {
      const handlers = new Set<(update: LiveTranscript) => void>();
      let resolve = () => {};
      let endReason: string | undefined;
      const session: FakeSession = {
        audio: 0,
        closed: false,
        ended: new Promise<void>((done) => {
          resolve = done;
        }),
        get endReason() {
          return endReason;
        },
        sendAudio() {
          session.audio += 1;
        },
        ...(options.hears === true ? { hear: () => {} } : {}),
        onTranscript(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        say(update) {
          for (const handler of handlers) handler(update);
        },
        end(reason) {
          endReason ??= reason;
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

const profile: VoiceProfile = { userName: "Alex", digest: "" };
const handOff: HandOff = async () => {};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  let at = 0;
  const live = fakeVoice();
  const local = fakeVoice({ hears: true });
  const told: string[] = [];
  const lines: string[] = [];
  const causes: string[] = [];
  const voice = withLiveVoiceFallback(live, local, {
    tell: (deviceId, text) => told.push(`${deviceId}: ${text}`),
    log: (line) => lines.push(line),
    voiceDown: async (reason) => {
      causes.push(reason);
      return "I can't hear you: I can't reach OpenAI.";
    },
    now: () => at,
  });
  return {
    voice,
    live,
    local,
    told,
    lines,
    causes,
    later: (ms: number) => {
      at += ms;
    },
  };
}

describe("hearing on this computer while the live voice is down", () => {
  it("says why it listens on this computer when it is something to fix", async () => {
    for (const [reason, said] of [
      ["key_rejected", "OpenAI turned down my key"],
      ["out_of_credit", "The OpenAI account is out of credit"],
    ] as const) {
      const t = setup();
      t.voice.start(profile, handOff, "computer");
      t.live.sessions[0]?.end(reason);
      await settle();
      expect(t.told).toEqual([
        `computer: ${said}, so I'm listening on this computer for now. Go ahead.`,
      ]);
    }
  });

  it("hears the user on this computer when the live voice can't connect, and says so", async () => {
    const t = setup();
    const session = t.voice.start(profile, handOff, "computer");
    // It is the live voice for now: audio goes to it, and words are not passed on as words.
    expect(session.hear).toBeUndefined();
    session.sendAudio(new Int16Array(160));
    expect(t.live.sessions[0]?.audio).toBe(1);
    const heard: string[] = [];
    session.onTranscript((update) => heard.push(update.text));

    t.live.sessions[0]?.end("could_not_connect");
    await settle();
    expect(t.local.sessions).toHaveLength(1);
    expect(t.told).toEqual([
      "computer: My live voice isn't working, so I'm listening on this computer for now. Go ahead.",
    ]);
    // The terminal says why, and what Varys does about it.
    expect(t.causes).toEqual(["could_not_connect"]);
    expect(t.lines).toEqual([
      "Hearing you on this computer until the live voice works again; trying it again in 5 minutes.",
    ]);

    // The conversation goes on: what the local voice hears comes through, and it didn't end.
    t.local.sessions[0]?.say({ speaker: "user", text: "What time is it?" });
    expect(heard).toEqual(["What time is it?"]);
    let ended = false;
    void session.ended.then(() => {
      ended = true;
    });
    await settle();
    expect(ended).toBe(false);
    await session.close();
    expect(t.local.sessions[0]?.closed).toBe(true);
    expect(session.endReason).toBe("close_requested");
  });

  it("keeps hearing on this computer for a while, then tries the live voice again", async () => {
    const t = setup();
    t.voice.start(profile, handOff, "computer");
    t.live.sessions[0]?.end("key_rejected");
    await settle();
    t.later(60_000);
    t.voice.start(profile, handOff, "computer");
    expect(t.live.sessions).toHaveLength(1);
    expect(t.local.sessions).toHaveLength(2);
    // Said once: the next conversation on this computer starts straight away.
    expect(t.told).toHaveLength(1);
    t.later(5 * 60_000);
    t.voice.start(profile, handOff, "computer");
    expect(t.live.sessions).toHaveLength(2);
  });

  it("goes on hearing on this computer when the connection drops, and tries the live voice next time", async () => {
    const t = setup();
    const session = t.voice.start(profile, handOff, "computer");
    const heard: string[] = [];
    session.onTranscript((update) => heard.push(update.text));
    t.live.sessions[0]?.say({ speaker: "user", text: "Check the build." });
    // A Wi-Fi blip mid-conversation: the conversation goes on, and Varys says so.
    t.live.sessions[0]?.end("connection_lost");
    await settle();
    expect(t.local.sessions).toHaveLength(1);
    expect(t.told).toEqual([
      "computer: I lost my connection to OpenAI, so I'm listening on this computer for now. Go ahead.",
    ]);
    expect(t.causes).toEqual(["connection_lost"]);
    t.local.sessions[0]?.say({ speaker: "user", text: "And run the tests." });
    expect(heard).toEqual(["Check the build.", "And run the tests."]);
    await session.close();

    // A blip doesn't keep the live voice away: the next conversation tries it at once.
    t.later(1000);
    t.voice.start(profile, handOff, "computer");
    expect(t.live.sessions).toHaveLength(2);
    expect(t.local.sessions).toHaveLength(1);
  });

  it("ends as usual for any other ending", async () => {
    const t = setup();
    const session = t.voice.start(profile, handOff, "computer");
    t.live.sessions[0]?.end("closed");
    await session.ended;
    expect(session.endReason).toBe("closed");
    expect(t.local.sessions).toEqual([]);
    expect(t.told).toEqual([]);
  });

  it("doesn't start hearing on this computer for a conversation that was closed", async () => {
    const t = setup();
    const session = t.voice.start(profile, handOff, "computer");
    const closing = session.close();
    t.live.sessions[0]?.end("could_not_connect");
    await closing;
    await settle();
    expect(t.local.sessions).toEqual([]);
  });
});
