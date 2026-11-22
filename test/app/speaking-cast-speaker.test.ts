import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { createSpeaking } from "../../src/app/speaking.js";
import { createConductor } from "../../src/conversation/conductor.js";
import type { AudioChunk, AudioSink } from "../../src/core/providers.js";
import { createLineServer } from "../../src/sensors/cast-lines.js";
import { createCastSpeaker } from "../../src/sensors/cast-speaker.js";

/** A port nothing listens on any more: the Cast speaker went off the network. */
async function deadPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("speaking on a Cast speaker", () => {
  it("says the whole answer on the place's other speaker when the Cast speaker can't be reached", async () => {
    const lines = createLineServer();
    const cast = createCastSpeaker({
      name: "Living Room speaker",
      where: async () => ({ address: "127.0.0.1", port: await deadPort() }),
      lines,
      connectMs: 1000,
    });
    const texts = new Map<number, string>();
    const heard: string[] = [];
    let castThere = true;
    // The place's speaker: the Cast speaker while it is a device, the Mac after it is lost.
    const speakers: AudioSink = {
      async play(_place, audio, signal) {
        if (castThere) {
          castThere = false;
          await cast.play(audio, signal);
          return;
        }
        for await (const chunk of audio) heard.push(texts.get(chunk.samples[0] ?? 0) ?? "?");
      },
      playsLines: () => castThere,
    };
    const speaking = createSpeaking({
      listeners: [],
      conductor: createConductor(),
      textToSpeech: {
        async synthesize(text) {
          texts.set(text.length, text);
          return (async function* (): AsyncGenerator<AudioChunk> {
            yield {
              sampleRate: 24_000,
              channels: 1,
              samples: new Int16Array(240).fill(text.length),
            };
          })();
        },
      },
      speakers,
      recent: { recordSpoken() {} },
      speakerFor: (deviceId) => deviceId ?? "home",
      nameOf: (id) => id,
      trace() {},
      log() {},
      traceLine() {},
      now: () => Date.now(),
    });
    try {
      const speech = speaking.startSpeech("home");
      speech.end("The build is green. Sam merged the login fix. Two reviews wait on you.");
      await speech.done;
      // Nothing played on the Cast speaker, so the Mac says all of it.
      expect(heard).toEqual([
        "The build is green.",
        "Sam merged the login fix.",
        "Two reviews wait on you.",
      ]);
    } finally {
      cast.close();
      lines.close();
    }
  });
});
