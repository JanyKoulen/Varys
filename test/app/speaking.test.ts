import { describe, expect, it } from "vitest";
import { createSpeaking } from "../../src/app/speaking.js";
import { createConductor } from "../../src/conversation/conductor.js";
import type { AudioChunk, AudioSink } from "../../src/core/providers.js";

/** Speaking for one place, with a voice whose each sentence is one piece of audio. */
function setup(speakers: AudioSink) {
  const texts = new Map<number, string>();
  const lines: string[] = [];
  const speaking = createSpeaking({
    listeners: [],
    conductor: createConductor(),
    textToSpeech: {
      async synthesize(text) {
        texts.set(text.length, text);
        return (async function* () {
          yield { sampleRate: 24_000, channels: 1, samples: new Int16Array(240).fill(text.length) };
        })();
      },
    },
    speakers,
    recent: { recordSpoken() {} },
    speakerFor: (deviceId) => deviceId ?? "kitchen",
    nameOf: (id) => id,
    trace() {},
    log: (line) => lines.push(line),
    traceLine() {},
    now: () => Date.now(),
  });
  const said = (chunk: AudioChunk) => texts.get(chunk.samples[0] ?? 0);
  return { speaking, said, lines };
}

describe("speaking", () => {
  it("says the rest on the place's speaker that is still there when one goes mid-speech", async () => {
    const heard: string[] = [];
    let phone = true;
    const t = setup({
      async play(_place, audio) {
        // The place's speaker: the phone while it is there, the Mac after.
        const device = phone ? "phone" : "mac";
        let pieces = 0;
        for await (const chunk of audio) {
          // The phone locks while it plays the second sentence, which the user doesn't hear.
          if (device === "phone" && ++pieces === 2) {
            phone = false;
            throw new Error("Device phone is not connected");
          }
          heard.push(`${device}: ${t.said(chunk)}`);
        }
      },
    });
    const speech = t.speaking.startSpeech("kitchen");
    speech.end("The build is green. Sam merged the login fix. Two reviews wait on you.");
    await speech.done;
    expect(heard).toEqual([
      "phone: The build is green.",
      "mac: Sam merged the login fix.",
      "mac: Two reviews wait on you.",
    ]);
  });

  it("tries the place's speaker once more, not again and again", async () => {
    let plays = 0;
    const t = setup({
      async play() {
        plays += 1;
        throw new Error("Device phone is not connected");
      },
    });
    const speech = t.speaking.startSpeech("kitchen");
    speech.end("The build is green.");
    await speech.done;
    expect(plays).toBe(2);
    expect(t.lines.filter((line) => line.startsWith("could not speak"))).toEqual([
      "could not speak on kitchen: Device phone is not connected",
      "could not speak on kitchen again: Device phone is not connected",
    ]);
  });
});
