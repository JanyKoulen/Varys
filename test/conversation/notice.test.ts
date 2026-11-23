import { describe, expect, it, vi } from "vitest";
import { createNoticing, type Noticed, type NoticeParts } from "../../src/conversation/notice.js";
import type { Utterance } from "../../src/voice/hearing.js";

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

function setup(overrides: Partial<NoticeParts> & { words?: string; noSpeechToText?: true } = {}) {
  let clock = 1_000_000;
  const opened: Noticed[] = [];
  const learned: Utterance[] = [];
  const details: string[] = [];
  const traces: string[] = [];
  const { words, noSpeechToText, ...given } = overrides;
  const parts: NoticeParts = {
    ...(noSpeechToText ? {} : { transcribe: async () => words ?? "" }),
    busy: () => false,
    canOpen: () => true,
    open: (_deviceId, noticed) => opened.push(noticed),
    learn: (_deviceId, heard) => learned.push(heard),
    nameOf: () => "the Mac",
    detail: (line) => details.push(line),
    trace: (line) => traces.push(line),
    now: () => clock,
    ...given,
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
    const quiet: [string, string][] = [];
    const { noticing, opened, details } = setup({
      words: "I'm going to make some tea",
      stayedQuiet: (deviceId, why) => quiet.push([deviceId, why]),
    });
    await noticing.notice("mac", utterance());
    expect(opened).toEqual([]);
    expect(details).toEqual([
      `stayed quiet about "I'm going to make some tea" on the Mac: it didn't sound like a question or a request`,
    ]);
    // The terminal view is told why, never the words.
    expect(quiet).toEqual([["mac", "it didn't sound like a question or a request"]]);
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
    const none = setup({ noSpeechToText: true });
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

  it("stops what Varys says on 'stop' or 'wait', even from across the room", async () => {
    const stopped: string[] = [];
    const far = utterance({ mine: false, close: false, why: "it was far from the device" });
    const { noticing, opened, details } = setup({
      words: "Stop.",
      speaking: () => true,
      stopSpeaking: (deviceId) => stopped.push(deviceId),
      saying: () => "Your sister wrote back: she loves the picture",
    });
    await noticing.notice("mac", far);
    expect(stopped).toEqual(["mac"]);
    expect(opened).toEqual([]);
    expect(details).toEqual([`stopped talking on the Mac: the user said "Stop."`]);
  });

  it("doesn't stop for someone else's voice, a long stretch of talk, or its own words heard back", async () => {
    const parts = (words: string) => {
      const stopped: string[] = [];
      const transcribe = vi.fn(async () => words);
      const made = setup({
        transcribe,
        speaking: () => true,
        stopSpeaking: (deviceId) => stopped.push(deviceId),
        saying: () => "Hold on, I'll ask your sister",
      });
      return { ...made, stopped, transcribe };
    };
    const other = parts("stop");
    await other.noticing.notice("mac", utterance({ mine: false, close: false, voice: "other" }));
    expect(other.transcribe).not.toHaveBeenCalled();
    expect(other.stopped).toEqual([]);

    const long = parts("stop");
    await long.noticing.notice("mac", utterance({ mine: false, close: false, endedAt: 6000 }));
    expect(long.transcribe).not.toHaveBeenCalled();
    expect(long.stopped).toEqual([]);

    const echo = parts("hold on");
    await echo.noticing.notice("mac", utterance({ mine: false, close: false }));
    expect(echo.transcribe).toHaveBeenCalled();
    expect(echo.stopped).toEqual([]);

    // Varys isn't saying anything: far sound stays far sound.
    const quiet = setup({ words: "stop", speaking: () => false, stopSpeaking: () => {} });
    await quiet.noticing.notice("mac", utterance({ mine: false, close: false, why: "far" }));
    expect(quiet.traces).toEqual(["stayed quiet about sound on the Mac: far"]);
  });

  describe("heard on this computer first", () => {
    it("keeps talk that isn't for Varys on this computer", async () => {
      const transcribe = vi.fn(async () => "I'm going to make some tea");
      const quiet: string[] = [];
      const { noticing, opened, details } = setup({
        transcribe,
        hearHere: async () => " I'm going to make some tea ",
        stayedQuiet: (_deviceId, why) => quiet.push(why),
      });
      await noticing.notice("mac", utterance());
      expect(transcribe).not.toHaveBeenCalled();
      expect(opened).toEqual([]);
      expect(details).toEqual([
        `stayed quiet about "I'm going to make some tea" on the Mac: it didn't sound meant for Varys, heard on this computer`,
      ]);
      expect(quiet).toEqual(["it didn't sound meant for Varys"]);
    });

    it("sends what may be for Varys on, and goes by the transcription's words", async () => {
      const transcribe = vi.fn(async () => "Varys, play some jazz.");
      const { noticing, opened } = setup({
        transcribe,
        hearHere: async () => "Berries play some jazz",
      });
      await noticing.notice("mac", utterance());
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(opened.map((noticed) => [noticed.words, noticed.confirm])).toEqual([
        ["Varys, play some jazz.", false],
      ]);
    });

    it("sends a question on just after Varys spoke", async () => {
      const transcribe = vi.fn(async () => "What compensation?");
      const { noticing, opened } = setup({
        transcribe,
        hearHere: async () => "what compensation?",
        saidAt: () => 1_000_000 - 5_000,
      });
      await noticing.notice("mac", utterance());
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(opened).toHaveLength(1);
    });

    it("stays quiet when it can't hear on this computer, rather than ask the cloud", async () => {
      const transcribe = vi.fn(async () => "Varys, play some jazz.");
      const { noticing, opened, details } = setup({
        transcribe,
        hearHere: async () => {
          throw new Error("the nearby speech check is still downloading");
        },
      });
      await noticing.notice("mac", utterance());
      expect(transcribe).not.toHaveBeenCalled();
      expect(opened).toEqual([]);
      expect(details).toEqual([
        "stayed quiet about speech on the Mac: it could not be heard on this computer: the nearby speech check is still downloading",
      ]);
    });

    it("hears 'stop' on this computer alone", async () => {
      const transcribe = vi.fn(async () => "Stop.");
      const stopped: string[] = [];
      const { noticing } = setup({
        transcribe,
        hearHere: async () => "Stop.",
        speaking: () => true,
        stopSpeaking: (deviceId) => stopped.push(deviceId),
        saying: () => "Your sister wrote back",
      });
      await noticing.notice("mac", utterance({ mine: false, close: false }));
      expect(stopped).toEqual(["mac"]);
      expect(transcribe).not.toHaveBeenCalled();
    });

    it("makes sure of 'Varys, stop' with the transcription, as the name is misheard here", async () => {
      const transcribe = vi.fn(async () => "Varys, stop.");
      const stopped: string[] = [];
      const { noticing } = setup({
        transcribe,
        hearHere: async () => "Very stop",
        speaking: () => true,
        stopSpeaking: (deviceId) => stopped.push(deviceId),
        saying: () => "Your sister wrote back",
      });
      await noticing.notice("mac", utterance({ mine: false, close: false }));
      expect(stopped).toEqual(["mac"]);
      expect(transcribe).toHaveBeenCalledTimes(1);
    });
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
