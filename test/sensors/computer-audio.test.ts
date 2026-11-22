import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioBackend } from "../../src/sensors/audio-backend.js";
import { FRAME_SAMPLES } from "../../src/sensors/call-audio.js";
import { createComputerAudioPeer, startComputerAudio } from "../../src/sensors/computer-audio.js";
import { type FakeProcess, fakeProcess } from "./fake-audio-process.js";

/** A backend with a recorder and a player of its own, or one process for both. */
function fakeBackend(options: { shared?: boolean; echoCancelling?: boolean } = {}) {
  const runs: Array<{ recorder: FakeProcess; player: FakeProcess }> = [];
  let closes = 0;
  const backend: AudioBackend = {
    label: "Fake audio",
    echoCancelling: options.echoCancelling ?? true,
    start() {
      const recorder = fakeProcess("record", []);
      const player = options.shared === true ? recorder : fakeProcess("play", []);
      runs.push({ recorder, player });
      return { recorder: recorder.process, player: player.process };
    },
    async close() {
      closes += 1;
    },
  };
  return { backend, runs, closes: () => closes };
}

/** A peer started on Varys's side with a mixer that says `speech()` for each frame. */
function setup(speech: () => number = () => 0, options: { shared?: boolean } = {}) {
  const fake = fakeBackend(options);
  const lines: string[] = [];
  const heard: number[] = [];
  let pulled = 0;
  const peer = createComputerAudioPeer({ backend: fake.backend, log: (line) => lines.push(line) });
  let closed = false;
  peer.onClose(() => {
    closed = true;
  });
  peer.start({
    nextFrame: () => {
      pulled += 1;
      return new Int16Array(FRAME_SAMPLES).fill(speech());
    },
    heard: (samples) => heard.push(...samples),
  });
  return { peer, ...fake, lines, heard, pulled: () => pulled, closed: () => closed };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the computer's own audio", () => {
  it("hands on what the microphone hears, even when a sample is split between reads", async () => {
    const t = setup();
    const recorder = t.runs[0]?.recorder;
    recorder?.stdout.write(Buffer.from([0x01, 0x00, 0xff]));
    recorder?.stdout.write(Buffer.from([0xff]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.heard).toEqual([1, -1]);
    t.peer.close();
  });

  it("takes Varys's audio in real time and sends the player nothing while Varys is quiet", async () => {
    vi.useFakeTimers();
    const t = setup();
    await vi.advanceTimersByTimeAsync(1000);
    // Fifty 20 ms frames in a second, all silence, none sent.
    expect(t.pulled()).toBe(50);
    expect(t.runs[0]?.player.written).toEqual([]);
    t.peer.close();
  });

  it("keeps taking Varys's audio when the computer's clock is set back", async () => {
    vi.useFakeTimers();
    const t = setup();
    await vi.advanceTimersByTimeAsync(1000);
    // The clock is corrected a minute back, as time sync may do.
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pulled()).toBe(100);
    t.peer.close();
  });

  it("sends speech with a little silence ahead of it, and stops half a second after it ends", async () => {
    vi.useFakeTimers();
    let value = 0;
    const t = setup(() => value);
    await vi.advanceTimersByTimeAsync(200);
    value = 7;
    await vi.advanceTimersByTimeAsync(100);
    value = 0;
    await vi.advanceTimersByTimeAsync(2000);
    const written = t.runs[0]?.player.written ?? [];
    const lead = written.findIndex((sample) => sample !== 0);
    // 120 ms of silence at 48 kHz, then the speech, then 500 ms of its silence.
    expect(lead).toBe(5760);
    expect(written.filter((sample) => sample === 7)).toHaveLength(5 * FRAME_SAMPLES);
    expect(written.length - lead - 5 * FRAME_SAMPLES).toBe(25 * FRAME_SAMPLES);
    // Talking again starts with a fresh lead.
    const sent = written.length;
    value = 3;
    await vi.advanceTimersByTimeAsync(40);
    const again = written.slice(sent);
    expect(again.findIndex((sample) => sample !== 0)).toBe(5760);
    t.peer.close();
  });

  it("starts recording and playing again when they stop, and says when it is back", async () => {
    vi.useFakeTimers();
    const t = setup();
    t.runs[0]?.player.exit(1);
    // The recorder of the same run is stopped with it.
    expect(t.runs[0]?.recorder.killed).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.runs).toHaveLength(2);
    t.runs[1]?.recorder.stdout.write(Buffer.from([0, 0]));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.lines).toContain("Computer audio is back");
    expect(t.closed()).toBe(false);
    t.peer.close();
  });

  it("tries once a minute after it keeps failing, and closes at once without a microphone", async () => {
    vi.useFakeTimers();
    const t = setup();
    for (let attempt = 0; attempt < 6; attempt++) {
      t.runs.at(-1)?.recorder.exit(1);
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.runs).toHaveLength(6);
    expect(t.lines).toContain("Computer audio keeps stopping; trying again every minute");
    await vi.advanceTimersByTimeAsync(58_000);
    expect(t.runs).toHaveLength(7);
    t.runs.at(-1)?.recorder.exit(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.runs).toHaveLength(8);
    // Said once, and back when the microphone is heard again.
    expect(t.lines.filter((line) => line.includes("keeps stopping"))).toHaveLength(1);
    t.runs.at(-1)?.recorder.stdout.write(Buffer.from([0, 0]));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.lines.at(-1)).toBe("Computer audio is back");
    expect(t.closed()).toBe(false);
    t.peer.close();
    expect(t.closes()).toBe(1);

    const windows = setup(() => 0, { shared: true });
    windows.runs[0]?.recorder.exit(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(windows.runs).toHaveLength(1);
    expect(windows.closed()).toBe(true);
    expect(windows.lines).toContain(
      "Computer audio is off: the microphone or speaker could not be opened",
    );
  });

  it("starts again only once the backend set up again what it lost", async () => {
    vi.useFakeTimers();
    const t = setup();
    let lost = true;
    t.backend.recover = async () => {
      if (lost) throw new Error("the echo canceller couldn't be loaded again; trying again");
    };
    t.runs[0]?.recorder.exit(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.runs).toHaveLength(1);
    expect(t.lines).toEqual([
      "Computer audio: the echo canceller couldn't be loaded again; trying again",
    ]);
    lost = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.runs).toHaveLength(2);
    t.peer.close();
  });

  it("logs what the tools say, but not the breaks between sentences", async () => {
    const t = setup();
    t.runs[0]?.player.stderr.write("underrun!!! (at least 12.3 ms long)\nStream error: gone\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.lines).toEqual(["Computer audio: Stream error: gone"]);
    t.peer.close();
  });

  it("closes its processes and undoes the setup when closed", () => {
    const t = setup();
    t.peer.close();
    expect(t.runs[0]?.recorder.killed).toBe(true);
    expect(t.runs[0]?.player.killed).toBe(true);
    expect(t.closes()).toBe(1);
    expect(t.closed()).toBe(true);
  });

  it("says whether its microphone hears its own speaker", () => {
    expect(
      createComputerAudioPeer({ backend: fakeBackend().backend, log: () => {} }).echoCancelling,
    ).toBe(true);
    expect(
      createComputerAudioPeer({
        backend: fakeBackend({ echoCancelling: false }).backend,
        log: () => {},
      }).echoCancelling,
    ).toBe(false);
  });
});

describe("the computer's own devices", () => {
  it("lists them as they change, and starts recording and playing again on a picked one", async () => {
    const fake = fakeBackend();
    const listed = [{ uid: "bluez_output.A0", name: "JBL Flip 5", input: false, output: true }];
    const reroutes: unknown[] = [];
    fake.backend.devices = async () => listed;
    fake.backend.reroute = async (route) => {
      reroutes.push(route);
    };
    const lines: string[] = [];
    const peer = createComputerAudioPeer({
      backend: fake.backend,
      log: (line) => lines.push(line),
      devicesMs: 5,
    });
    let changes = 0;
    peer.routes?.onDevices(() => {
      changes += 1;
    });
    peer.start({ nextFrame: () => new Int16Array(960), heard: () => {} });
    await vi.waitFor(() => expect(peer.routes?.devices()).toEqual(listed));
    expect(changes).toBe(1);
    peer.routes?.use({ speaker: "bluez_output.A0" });
    await vi.waitFor(() => expect(fake.runs).toHaveLength(2));
    expect(reroutes).toEqual([{ speaker: "bluez_output.A0" }]);
    expect(lines).toContain("Computer audio now uses the default microphone and JBL Flip 5");
    // The first recorder was stopped for it: its exit starts nothing more.
    fake.runs[0]?.recorder.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.runs).toHaveLength(2);
    peer.close();
  });

  it("has none to pick from a sound system that can't list them", () => {
    const peer = createComputerAudioPeer({ backend: fakeBackend().backend, log: () => {} });
    expect(peer.routes).toBeUndefined();
  });
});

describe("starting the computer's audio", () => {
  it("says why it is off when Windows has no compiler", async () => {
    const lines: string[] = [];
    // A folder without the helper built in it, on a computer without the C# compiler.
    const peer = await startComputerAudio({
      binDir: "/nonexistent/varys-bin",
      settings: {},
      log: (line) => lines.push(line),
      platform: "win32",
    });
    if (process.platform === "win32") {
      peer?.close();
      return;
    }
    expect(peer).toBeUndefined();
    expect(lines.at(-1)).toMatch(/^Computer audio is off \(.*C# compiler.*\); using the console/);
  });
});
