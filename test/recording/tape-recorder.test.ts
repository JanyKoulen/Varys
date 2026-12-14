import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTape, type TapeEntry } from "../../src/recording/tape.js";
import { createTapeRecorder, type TapeRecorder } from "../../src/recording/tape-recorder.js";
import type { LiveSocket } from "../../src/voice/live-conversation/openai.js";

/** 100 ms of audio at 16 kHz, as the live voice carries it. */
const audio = Buffer.alloc(3200).toString("base64");

describe("createTapeRecorder", () => {
  let dir = "";
  let clock = 0;
  let recorder: TapeRecorder;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-tape-"));
    clock = 0;
    recorder = createTapeRecorder({
      dir,
      start: () => ({ user: "Alex", voice: "learning" }),
      now: () => clock,
      date: () => new Date(2026, 10, 11, 13, 40, 5),
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function entries(): Promise<TapeEntry[]> {
    recorder.close();
    const [name] = await readdir(dir);
    return parseTape(await readFile(join(dir, name ?? ""), "utf8")).entries;
  }

  /** A live voice connection that records what it was sent, and can send events back. */
  function fakeLive() {
    const sent: string[] = [];
    let inner: LiveSocket | undefined;
    const connect = recorder.live(() => {
      inner = {
        send: (text) => sent.push(text),
        close: () => {},
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      return inner;
    });
    const socket = connect("wss://live", {});
    const got: string[] = [];
    socket.onmessage = (text) => got.push(text);
    return {
      socket,
      sent,
      got,
      emit: (event: Record<string, unknown>) => inner?.onmessage?.(JSON.stringify(event)),
    };
  }

  it("writes nothing until something happens, then a private file that starts with its header", async () => {
    expect(await readdir(dir)).toEqual([]);
    clock = 1500;
    recorder.wake("mac");
    recorder.close();

    const [name] = await readdir(dir);
    expect(name).toBe("tape-2026-11-11-134005.jsonl");
    if (process.platform !== "win32") {
      expect(((await stat(join(dir, name ?? ""))).mode & 0o777).toString(8)).toBe("600");
    }
    const tape = parseTape(await readFile(join(dir, name ?? ""), "utf8"));
    expect(tape.start).toMatchObject({ user: "Alex", voice: "learning", v: 1 });
    expect(tape.entries).toEqual([{ t: 1500, kind: "wake", device: "mac" }]);
  });

  it("records the live voice both ways, unchanged, with its audio left out and runs of it joined", async () => {
    const live = fakeLive();
    const start = {
      type: "session.start",
      event_id: "e1",
      session: { model: "gpt-live", instructions: "Alex's profile…", input: ["recent events"] },
    };
    live.socket.send(JSON.stringify(start));
    for (const at of [100, 200, 300]) {
      clock = at;
      live.socket.send(JSON.stringify({ type: "session.input_audio.append", audio }));
    }
    clock = 350;
    live.emit({ type: "session.input_transcript.delta", delta: "hi" });
    clock = 2000;
    live.socket.send(JSON.stringify({ type: "session.input_audio.append", audio }));

    // What Varys and the live voice send each other goes through as it was.
    expect(JSON.parse(live.sent[0] ?? "")).toEqual(start);
    expect(live.sent).toHaveLength(5);
    expect(live.got).toEqual(['{"type":"session.input_transcript.delta","delta":"hi"}']);
    expect(await entries()).toEqual([
      // Never the instructions, which carry the user's profile.
      {
        t: 0,
        kind: "live",
        session: 1,
        dir: "sent",
        event: { type: "session.start", session: { model: "gpt-live" } },
      },
      {
        t: 100,
        kind: "live",
        session: 1,
        dir: "sent",
        event: { type: "session.input_audio.append", ms: 300 },
      },
      {
        t: 350,
        kind: "live",
        session: 1,
        dir: "got",
        event: { type: "session.input_transcript.delta", delta: "hi" },
      },
      {
        t: 2000,
        kind: "live",
        session: 1,
        dir: "sent",
        event: { type: "session.input_audio.append", ms: 100 },
      },
    ]);
  });

  it("records stretches of speech as the speech detector hears them, ended by a pause", async () => {
    let speech = true;
    const ears = recorder.ears(() => () => ({ speech, levelDb: speech ? -20 : -60 }))("mac");
    const chunk = new Int16Array(1600); // 100 ms
    for (const [at, talking] of [
      [100, true],
      [200, true],
      [300, false],
      [800, false],
      [900, true],
    ] as const) {
      clock = at;
      speech = talking;
      ears(chunk);
    }
    clock = 1500;
    // No audio comes for a while, then speech again: that is a new stretch too.
    ears(chunk);

    expect(await entries()).toEqual([
      { t: 0, kind: "speech", device: "mac", ms: 200, db: -20 },
      { t: 800, kind: "speech", device: "mac", ms: 100, db: -20 },
      { t: 1400, kind: "speech", device: "mac", ms: 100, db: -20 },
    ]);
  });

  it("records where the user's words went, and Claude's answer as it came", async () => {
    const route = recorder.route(async () => ({
      answer: async (onText) => {
        clock += 1200;
        onText("Twelve degrees ");
        clock += 800;
        onText("and dry.");
        return "Twelve degrees and dry.";
      },
    }));
    clock = 5000;
    const routed = await route("what's the weather", { working: false });
    if (!("answer" in routed)) throw new Error("expected an answer");
    const pieces: string[] = [];
    await routed.answer((text) => pieces.push(text), new AbortController().signal);

    expect(pieces).toEqual(["Twelve degrees ", "and dry."]);
    expect(await entries()).toEqual([
      { t: 5000, kind: "routed", words: "what's the weather", to: "answer" },
      {
        t: 5000,
        kind: "answer",
        words: "what's the weather",
        firstMs: 1200,
        ms: 2000,
        text: "Twelve degrees and dry.",
        cancelled: false,
      },
    ]);
  });

  it("keeps a week of tapes", async () => {
    await writeFile(join(dir, "tape-2026-11-01-090000.jsonl"), "");
    await writeFile(join(dir, "tape-2026-11-05-090000.jsonl"), "");
    await writeFile(join(dir, "notes.txt"), "");
    recorder.wake("mac");
    recorder.close();

    expect((await readdir(dir)).sort()).toEqual([
      "notes.txt",
      "tape-2026-11-05-090000.jsonl",
      "tape-2026-11-11-134005.jsonl",
    ]);
  });

  it("starts a new tape each day of a long run, so only a week is kept", async () => {
    let today = new Date(2026, 10, 1, 9, 0, 0);
    const long = createTapeRecorder({
      dir,
      start: () => ({}),
      now: () => today.getTime() - new Date(2026, 10, 1, 9, 0, 0).getTime(),
      date: () => new Date(today),
    });
    long.wake("mac");
    today = new Date(2026, 10, 1, 23, 0, 0);
    long.wake("mac");
    today = new Date(2026, 10, 9, 10, 30, 0);
    long.wake("mac");
    long.close();

    // The first day's tape is more than a week old by the ninth, and goes.
    expect(await readdir(dir)).toEqual(["tape-2026-11-09-103000.jsonl"]);
    const tape = parseTape(await readFile(join(dir, "tape-2026-11-09-103000.jsonl"), "utf8"));
    // Times still count from when recording began, as the header says.
    expect(tape.start.at).toBe(new Date(2026, 10, 1, 9, 0, 0).toISOString());
    expect(tape.entries.map((entry) => entry.t)).toEqual([8 * 86_400_000 + 5_400_000]);
  });

  it("says once when it can't write, and tries again a minute later", async () => {
    const problems: string[] = [];
    let time = 0;
    const flaky = createTapeRecorder({
      dir: join(dir, "tapes"),
      start: () => ({}),
      now: () => time,
      onError: (problem) => problems.push(problem),
    });
    await writeFile(join(dir, "tapes"), "in the way");
    flaky.wake("mac");
    time = 30_000;
    flaky.wake("mac");
    expect(problems).toHaveLength(1);

    await rm(join(dir, "tapes"));
    time = 90_000;
    flaky.wake("mac");
    expect(await readdir(join(dir, "tapes"))).toHaveLength(1);
    expect(problems).toHaveLength(1);
  });

  it("starts a new tape when the user cleared the tapes folder", async () => {
    recorder.wake("mac");
    await rm(dir, { recursive: true });
    recorder.wake("mac");
    expect(await readdir(dir)).toHaveLength(1);
  });

  it("checks voices as before, and records how alike each was", async () => {
    const check = {
      threshold: 0.4,
      ready: () => true,
      score: (_speech: Int16Array[]) => 0.73456,
      learn: () => "learned",
    };
    const voice = recorder.voice(check);

    expect(voice.threshold).toBe(0.4);
    expect(voice.ready()).toBe(true);
    expect(voice.score([])).toBe(0.73456);
    expect(await entries()).toEqual([{ t: 0, kind: "voice", score: 0.735 }]);
  });
});
