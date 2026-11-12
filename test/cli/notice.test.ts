import { describe, expect, it, vi } from "vitest";
import { createNoticing, type Noticed, type NoticeParts } from "../../src/cli/notice.js";
import type { Utterance } from "../../src/voice/attention.js";

function utterance(overrides: Partial<Utterance> = {}): Utterance {
  return {
    startedAt: 0,
    endedAt: 1000,
    close: true,
    voice: "unknown",
    mine: true,
    busyRoom: false,
    audio: [new Int16Array(1600)],
    speech: [new Int16Array(1600)],
    ...overrides,
  };
}

function setup(overrides: Partial<NoticeParts> & { words?: string } = {}) {
  let clock = 1_000_000;
  const opened: Noticed[] = [];
  const learned: Utterance[] = [];
  const details: string[] = [];
  const traces: string[] = [];
  const parts: NoticeParts = {
    transcribe: async () => overrides.words ?? "",
    busy: () => false,
    canOpen: () => true,
    open: (_deviceId, noticed) => opened.push(noticed),
    learn: (_deviceId, heard) => learned.push(heard),
    nameOf: () => "the Mac",
    detail: (line) => details.push(line),
    trace: (line) => traces.push(line),
    now: () => clock,
    ...overrides,
  };
  return {
    noticing: createNoticing(parts),
    opened,
    learned,
    details,
    traces,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe("noticing speech outside a conversation", () => {
  it("opens a conversation for words said to Varys by name, and learns the user's voice", async () => {
    const { noticing, opened, learned, details } = setup({ words: "Varys, what's the weather?" });
    const heard = utterance();
    await noticing.notice("mac", heard);
    expect(opened).toEqual([
      { words: "Varys, what's the weather?", audio: heard.audio, confirm: false },
    ]);
    expect(learned).toEqual([heard]);
    expect(details).toEqual([
      `heard "Varys, what's the weather?" on the Mac without the wake word: it was said to Varys by name`,
    ]);
  });

  it("asks first about a request it isn't sure was meant for it", async () => {
    const { noticing, opened, learned } = setup({ words: "what's the weather" });
    await noticing.notice("mac", utterance());
    expect(opened.map((noticed) => noticed.confirm)).toEqual([true]);
    expect(learned).toEqual([]);
  });

  it("takes a request just after a conversation as more of it", async () => {
    const { noticing, opened, tick } = setup({ words: "and is it raining" });
    noticing.closed("mac");
    tick(30_000);
    await noticing.notice("mac", utterance());
    expect(opened.map((noticed) => noticed.confirm)).toEqual([false]);
  });

  it("stays quiet about talk that isn't for it, and says why", async () => {
    const { noticing, opened, details } = setup({ words: "I'm going to make some tea" });
    await noticing.notice("mac", utterance());
    expect(opened).toEqual([]);
    expect(details).toEqual([
      `stayed quiet about "I'm going to make some tea" on the Mac: it didn't sound like a question or a request`,
    ]);
  });

  it("doesn't take a request with the TV on, unless it was in the user's own voice", async () => {
    const tv = setup({ words: "what's the weather" });
    await tv.noticing.notice("mac", utterance({ busyRoom: true }));
    expect(tv.opened).toEqual([]);

    const user = setup({ words: "what's the weather" });
    await user.noticing.notice("mac", utterance({ busyRoom: true, voice: "user" }));
    expect(user.opened).toHaveLength(1);
  });

  it("doesn't listen while Varys is talking or waiting for an answer there", async () => {
    const transcribe = vi.fn(async () => "Varys, stop");
    const { noticing, opened, details } = setup({ transcribe, busy: () => true });
    await noticing.notice("mac", utterance());
    expect(transcribe).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(details).toEqual([
      "stayed quiet about speech on the Mac: Varys was talking or listening for an answer there",
    ]);
  });

  it("stays quiet without speech-to-text, or when it fails", async () => {
    const none = setup({ transcribe: undefined });
    await none.noticing.notice("mac", utterance());
    expect(none.details).toEqual([
      "stayed quiet about speech on the Mac: there is no speech-to-text to tell what was said",
    ]);

    const failing = setup({
      transcribe: async () => {
        throw new Error("offline");
      },
    });
    await failing.noticing.notice("mac", utterance());
    expect(failing.details).toEqual([
      "stayed quiet about speech on the Mac: it could not be turned into words: offline",
    ]);
  });

  it("checks one utterance at a time on a device", async () => {
    let finish = (_words: string) => {};
    const transcribe = () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      });
    const { noticing, opened, details } = setup({ transcribe });
    const first = noticing.notice("mac", utterance());
    await noticing.notice("mac", utterance());
    expect(details).toEqual([
      "stayed quiet about speech on the Mac: Varys was still checking what was said just before",
    ]);
    finish("Varys, play some jazz");
    await first;
    expect(opened.map((noticed) => noticed.words)).toEqual(["Varys, play some jazz"]);
  });

  it("opens nothing if a conversation opened while the words were worked out", async () => {
    let open = true;
    const { noticing, opened } = setup({
      transcribe: async () => {
        open = false;
        return "Varys, play some jazz";
      },
      canOpen: () => open,
    });
    await noticing.notice("mac", utterance());
    expect(opened).toEqual([]);
  });

  it("traces far sound in one line a minute, with how often it came", async () => {
    const transcribe = vi.fn(async () => "");
    const { noticing, traces, tick } = setup({ transcribe });
    const far = utterance({ mine: false, close: false, why: "it was far from the device" });
    await noticing.notice("mac", far);
    tick(10_000);
    await noticing.notice("mac", far);
    await noticing.notice("mac", far);
    tick(60_000);
    await noticing.notice("mac", far);
    expect(transcribe).not.toHaveBeenCalled();
    expect(traces).toEqual([
      "stayed quiet about sound on the Mac: it was far from the device",
      "stayed quiet about sound on the Mac: it was far from the device (3 times since the last note)",
    ]);
  });
});
