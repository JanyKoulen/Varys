import { describe, expect, it } from "vitest";
import { COMPUTER_AUDIO_DEVICE_ID } from "../../src/sensors/computer-audio.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME } from "../../src/sensors/mac-audio.js";
import { createFakePeer } from "../sensors/fake-peer.js";
import { startTestServer } from "./helpers.js";

/** A promise the test settles, as the Mac helper or the computer's audio becomes ready. */
function later<T>() {
  let settle: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("this computer's own audio", () => {
  it("hears and speaks for the place once ready, the Mac's before the computer's", async () => {
    const mac = createFakePeer();
    const computer = createFakePeer();
    const t = await startTestServer({
      macAudio: Promise.resolve(mac),
      computerAudio: Promise.resolve(computer),
    });
    try {
      await tick();
      const [place] = t.server.places.ids();
      expect(place).toBeDefined();
      expect(t.server.places.device(place ?? "", "microphone")?.id).toBe(MAC_AUDIO_DEVICE_ID);
      expect(t.server.places.device(place ?? "", "speaker")?.name).toBe(MAC_AUDIO_NAME);
      expect(t.server.sensorStatus(COMPUTER_AUDIO_DEVICE_ID)?.microphone).toBe(true);

      // The Mac's helper stops for good: the computer's audio takes over.
      mac.close();
      expect(t.server.places.device(place ?? "", "microphone")?.id).toBe(COMPUTER_AUDIO_DEVICE_ID);
    } finally {
      await t.cleanup();
    }
  });

  it("closes both when the server closes", async () => {
    const mac = createFakePeer();
    const computer = createFakePeer();
    const t = await startTestServer({
      macAudio: Promise.resolve(mac),
      computerAudio: Promise.resolve(computer),
    });
    await tick();
    await t.cleanup();
    expect(mac.closed).toBe(true);
    expect(computer.closed).toBe(true);
  });

  it("closes audio that is only ready after the server closed", async () => {
    const macReady = later<ReturnType<typeof createFakePeer>>();
    const t = await startTestServer({ macAudio: macReady.promise });
    await t.cleanup();
    const mac = createFakePeer();
    macReady.settle(mac);
    await tick();
    expect(mac.closed).toBe(true);
    expect(t.server.sensorStatus(MAC_AUDIO_DEVICE_ID)).toBeUndefined();
  });
});
