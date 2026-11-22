import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMPUTER_AUDIO_DEVICE_ID } from "../../src/sensors/computer-audio.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME } from "../../src/sensors/mac-audio.js";
import { startServer } from "../../src/server/start.js";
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

  it("offers the Mac's own microphones and speakers, and switches the Mac's audio to a picked one", async () => {
    const devices = [
      { uid: "BuiltInSpeakerDevice", name: "MacBook Air Speakers", input: false, output: true },
      {
        uid: "BuiltInMicrophoneDevice",
        name: "MacBook Air Microphone",
        input: true,
        output: false,
      },
      { uid: "airpods", name: "AirPods", input: true, output: true },
    ];
    const listeners = new Set<() => void>();
    const routes: unknown[] = [];
    const mac = Object.assign(createFakePeer(), {
      routes: {
        devices: () => devices,
        onDevices(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        use: (route: unknown) => routes.push(route),
      },
    });
    const t = await startTestServer({ macAudio: Promise.resolve(mac) });
    try {
      await tick();
      const [place] = t.server.places.list();
      expect(place?.options.speaker.map((device) => device.name)).toEqual([
        MAC_AUDIO_NAME,
        "MacBook Air Speakers",
        "AirPods",
      ]);
      expect(place?.options.microphone.map((device) => device.name)).toEqual([
        MAC_AUDIO_NAME,
        "MacBook Air Microphone",
        "AirPods",
      ]);
      // Varys follows the Mac's own choice until one is picked.
      expect(t.server.places.device("home", "speaker")?.name).toBe(MAC_AUDIO_NAME);

      await t.server.places.choose("speaker", "airpods");
      expect(t.server.places.device("home", "speaker")?.name).toBe("AirPods");
      expect(routes.at(-1)).toEqual({ speaker: "airpods" });
      // What the place says still goes out through the Mac's audio.
      expect(t.server.places.speaking.isSpeaking("home")).toBe(false);

      // The AirPods go away: back to the Mac's default speaker.
      devices.pop();
      for (const listener of listeners) listener();
      expect(t.server.places.device("home", "speaker")?.name).toBe(MAC_AUDIO_NAME);
      expect(routes.at(-1)).toEqual({});
    } finally {
      await t.cleanup();
    }
  });

  it("tells apart devices with one name: two headsets by number, a microphone and speaker by role", async () => {
    const devices = [
      { uid: "out-1", name: "Built-in Audio", input: false, output: true },
      { uid: "in-1", name: "Built-in Audio", input: true, output: false },
      { uid: "usb-b", name: "USB Headset", input: false, output: true },
      { uid: "usb-a", name: "USB Headset", input: false, output: true },
    ];
    const routes: unknown[] = [];
    const computer = Object.assign(createFakePeer(), {
      routes: {
        devices: () => devices,
        onDevices: () => () => {},
        use: (r: unknown) => routes.push(r),
      },
    });
    const t = await startTestServer({ computerAudio: Promise.resolve(computer) });
    try {
      await tick();
      const [place] = t.server.places.list();
      expect(place?.options.speaker.map((device) => device.name)).toEqual([
        "Computer speakers and mic",
        "Built-in Audio",
        "USB Headset 2",
        "USB Headset",
      ]);
      // "Built-in Audio" is a microphone and a speaker: the role says which.
      await t.server.places.choose("microphone", "built-in audio");
      expect(routes.at(-1)).toEqual({ microphone: "in-1" });
      await t.server.places.choose("speaker", "USB Headset 2");
      expect(routes.at(-1)).toEqual({ microphone: "in-1", speaker: "usb-b" });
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

  it("closes it when Varys can't start because the port is taken, so it doesn't keep recording", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-home-"));
    const pagesDir = join(home, "pages");
    await mkdir(join(pagesDir, "console"), { recursive: true });
    await writeFile(join(pagesDir, "console", "index.html"), "<!doctype html>");
    // Another Varys already has the port.
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as { port: number }).port;
    const mac = createFakePeer();
    const computerReady = later<ReturnType<typeof createFakePeer>>();
    try {
      await expect(
        startServer({
          home,
          pagesDir,
          port,
          host: "127.0.0.1",
          addresses: [],
          log: () => {},
          findSpeakers: false,
          macAudio: Promise.resolve(mac),
          computerAudio: computerReady.promise,
        }),
      ).rejects.toThrow(/EADDRINUSE/);
      expect(mac.closed).toBe(true);

      // The computer's audio takes a moment longer: it is closed as soon as it is ready.
      const computer = createFakePeer();
      computerReady.settle(computer);
      await tick();
      expect(computer.started).toBe(false);
      expect(computer.closed).toBe(true);
    } finally {
      taken.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("closes it when Varys can't start because its paired devices can't be read", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-home-"));
    await writeFile(join(home, "devices.json"), "{ not json");
    const mac = createFakePeer();
    const computerReady = later<ReturnType<typeof createFakePeer>>();
    try {
      await expect(
        startServer({
          home,
          port: 0,
          host: "127.0.0.1",
          addresses: [],
          log: () => {},
          findSpeakers: false,
          macAudio: Promise.resolve(mac),
          computerAudio: computerReady.promise,
        }),
      ).rejects.toThrow(/devices\.json is not valid JSON/);
      await tick();
      expect(mac.closed).toBe(true);

      // The computer's audio takes a moment longer: it is closed as soon as it is ready.
      const computer = createFakePeer();
      computerReady.settle(computer);
      await tick();
      expect(computer.closed).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
