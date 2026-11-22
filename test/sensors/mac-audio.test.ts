import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRAME_SAMPLES } from "../../src/sensors/call-audio.js";
import { parseDevicesLine } from "../../src/sensors/helper-process.js";
import { askMicrophone, createMacAudioPeer, routeArgs } from "../../src/sensors/mac-audio.js";

interface FakeHelper {
  process: ChildProcess;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  levels: PassThrough;
  written(): number;
  exit(code: number | null): void;
  /** What Node does when the helper can't be started: an error, and no exit. */
  fail(error: Error): void;
}

function fakeHelper(): FakeHelper {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const levels = new PassThrough();
  let bytes = 0;
  stdin.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
  });
  const emitter = new EventEmitter();
  const process = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, levels],
    kill: () => true,
  }) as unknown as ChildProcess;
  return {
    process,
    stdin,
    stdout,
    stderr,
    levels,
    written: () => bytes / 2,
    exit: (code) => emitter.emit("exit", code),
    fail: (error) => emitter.emit("error", error),
  };
}

function setup() {
  const helpers: FakeHelper[] = [];
  const spawned: string[][] = [];
  const lines: string[] = [];
  const heard: Int16Array[] = [];
  let pulled = 0;
  const volume = { level: 0.6 };
  const peer = createMacAudioPeer({
    helper: "/bin/varys-audio",
    log: (line) => lines.push(line),
    volume: {
      read: async () => volume.level,
      write: async (level) => {
        volume.level = level;
      },
    },
    spawn: (_path, args) => {
      const helper = fakeHelper();
      helpers.push(helper);
      spawned.push(args);
      return helper.process;
    },
  });
  let closed = false;
  peer.onClose(() => {
    closed = true;
  });
  peer.start({
    nextFrame: () => {
      pulled += 1;
      return new Int16Array(FRAME_SAMPLES);
    },
    heard: (samples) => heard.push(samples),
  });
  return {
    peer,
    helpers,
    spawned,
    lines,
    heard,
    volume,
    pulled: () => pulled,
    closed: () => closed,
  };
}

/** The newest helper is up and running a while, then the Mac's audio devices change. */
async function devicesChange(t: ReturnType<typeof setup>) {
  const helper = t.helpers.at(-1);
  helper?.stderr.write("ready\n");
  await vi.advanceTimersByTimeAsync(2000);
  helper?.exit(3);
  await vi.advanceTimersByTimeAsync(0);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Mac audio", () => {
  it("reads the Mac's microphones and speakers from the helper, and leaves out what it can't", () => {
    expect(
      parseDevicesLine(
        'devices [{"uid":"BuiltInSpeakerDevice","name":"MacBook Air Speakers","input":false,"output":true},{"name":"no uid"},{"uid":"x","name":" "}]',
      ),
    ).toEqual([
      { uid: "BuiltInSpeakerDevice", name: "MacBook Air Speakers", input: false, output: true },
    ]);
    expect(
      parseDevicesLine(
        'devices [{"uid":"a","name":"Air\\u001bPods\\u0007","input":true,"output":true}]',
      ),
    ).toEqual([{ uid: "a", name: "AirPods", input: true, output: true }]);
    expect(parseDevicesLine("devices {")).toBeUndefined();
    expect(parseDevicesLine("ready")).toBeUndefined();
    expect(routeArgs({})).toEqual([]);
    expect(routeArgs({ microphone: "m", speaker: "s" })).toEqual([
      "--microphone",
      "m",
      "--speaker",
      "s",
    ]);
  });

  it("lists the Mac's devices as they change, and starts the helper again for a picked one", async () => {
    vi.useFakeTimers();
    const t = setup();
    const routes = t.peer.routes;
    let changes = 0;
    routes?.onDevices(() => {
      changes += 1;
    });
    const airpods = { uid: "airpods", name: "AirPods", input: true, output: true };
    t.helpers[0]?.stderr.write(`devices ${JSON.stringify([airpods])}\n`);
    t.helpers[0]?.stderr.write("ready\n");
    await vi.advanceTimersByTimeAsync(0);
    expect(routes?.devices()).toEqual([airpods]);
    expect(changes).toBe(1);
    expect(t.lines.join("\n")).not.toContain("devices");

    routes?.use({ speaker: "airpods" });
    expect(t.lines.at(-1)).toBe("Mac audio now uses the Mac's default microphone and AirPods");
    t.helpers[0]?.exit(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.spawned).toEqual([[], ["--speaker", "airpods"]]);
    expect(t.closed()).toBe(false);
    // The same devices again: nothing to start again.
    routes?.use({ speaker: "airpods" });
    expect(t.spawned).toHaveLength(2);
    // Voice processing won't run with them: the Mac's default ones, rather than none.
    t.helpers[1]?.exit(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.spawned.at(-1)).toEqual([]);
    expect(t.closed()).toBe(false);
  });

  it("turns music on the Mac down while the user may talk to Varys, and back up", async () => {
    const t = setup();
    // Nothing playing: nothing to turn down.
    await t.peer.quieter?.(true);
    expect(t.volume.level).toBe(0.6);
    await t.peer.quieter?.(false);
    // The Mac plays music: pairs of what the microphone heard and what the Mac played.
    const pairs = Buffer.alloc(480 * 4);
    for (let i = 0; i < 480; i++) pairs.writeInt16LE(1000, i * 4 + 2);
    t.helpers[0]?.stdout.write(pairs);
    await new Promise((resolve) => setImmediate(resolve));
    await t.peer.quieter?.(true);
    expect(t.volume.level).toBe(0.15);
    await t.peer.quieter?.(false);
    expect(t.volume.level).toBe(0.6);
    t.peer.close();
  });

  it("hands on what the microphone hears, even when a pair is split between reads", async () => {
    const t = setup();
    const helper = t.helpers[0];
    // Pairs: what the microphone heard, then what the Mac played (nothing, here).
    helper?.stdout.write(Buffer.from([0x01, 0x00, 0x00]));
    helper?.stdout.write(Buffer.from([0x00, 0xff, 0xff, 0x00, 0x00]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.heard.flatMap((samples) => Array.from(samples))).toEqual([1, -1]);
    t.peer.close();
  });

  it("takes what the Mac plays out of what the microphone hears, and says so", async () => {
    const t = setup();
    const helper = t.helpers[0];
    // Four seconds of the Mac playing a changing tone that the microphone hears 40 ms later.
    const rate = 48_000;
    const delay = (40 * rate) / 1000;
    const seconds = 4;
    const sound = (i: number) =>
      i < 0
        ? 0
        : Math.round(
            8000 * Math.sin(i * (0.05 + 0.04 * Math.floor(i / 9000))) * ((i % 9000) / 9000),
          );
    const pairs = Buffer.alloc(seconds * rate * 4);
    for (let i = 0; i < seconds * rate; i++) {
      pairs.writeInt16LE(Math.round(sound(i - delay) / 4), i * 4);
      pairs.writeInt16LE(sound(i), i * 4 + 2);
    }
    for (let at = 0; at < pairs.length; at += 4096)
      helper?.stdout.write(pairs.subarray(at, at + 4096));
    for (let turn = 0; turn < 100; turn++) await new Promise((resolve) => setImmediate(resolve));
    const heard = t.heard.flatMap((samples) => Array.from(samples));
    // All of it, but for the latest 10 ms or so, which it holds back.
    expect(heard.length).toBeGreaterThan(seconds * rate - 960);
    const loudness = (samples: number[]) =>
      Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    const before: number[] = [];
    for (let i = 3 * rate; i < heard.length; i++) before.push(pairs.readInt16LE(i * 4));
    expect(loudness(heard.slice(3 * rate))).toBeLessThan(loudness(before) / 10);
    expect(
      t.lines.some((line) =>
        /^Mac audio hears the Mac's own sound in its microphone, \d+ ms late/.test(line),
      ),
    ).toBe(true);
    t.peer.close();
  });

  it("keeps about 200 ms waiting, going by what the helper reports", async () => {
    vi.useFakeTimers();
    const t = setup();
    const helper = t.helpers[0];
    await vi.advanceTimersByTimeAsync(50);
    // Nothing is sent before the helper says its audio runs.
    expect(t.pulled()).toBe(0);
    helper?.stderr.write("ready\n");
    await vi.advanceTimersByTimeAsync(10);
    // 200 ms ahead: ten 20 ms frames.
    expect(t.pulled()).toBe(10);
    // Without a report, nothing is taken to have played yet.
    await vi.advanceTimersByTimeAsync(50);
    expect(t.pulled()).toBe(10);
    // 40 ms had played by the report, and 10 ms more by the next tick: three more frames.
    helper?.levels.write(`level ${8 * FRAME_SAMPLES} short 0\n`);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.pulled()).toBe(13);
    t.peer.close();
  });

  it("keeps topping up between reports as time passes, but not for a helper that stopped reporting", async () => {
    vi.useFakeTimers();
    const t = setup();
    const helper = t.helpers[0];
    helper?.stderr.write("ready\n");
    await vi.advanceTimersByTimeAsync(10);
    helper?.levels.write(`level ${10 * FRAME_SAMPLES} short 0\n`);
    await vi.advanceTimersByTimeAsync(0);
    const before = t.pulled();
    // 60 ms on, about three frames have played.
    await vi.advanceTimersByTimeAsync(60);
    expect(t.pulled() - before).toBe(3);
    // Long after, no more than 100 ms counts as played.
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pulled() - before).toBe(5);
    t.peer.close();
  });

  it("logs the breaks the helper eased over, at most every ten seconds", async () => {
    vi.useFakeTimers();
    const t = setup();
    const helper = t.helpers[0];
    helper?.stderr.write("ready\n");
    helper?.levels.write("level 0 short 2\n");
    await vi.advanceTimersByTimeAsync(10);
    const logged = () => t.lines.filter((line) => line.startsWith("Mac audio ran out"));
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatch(/^Mac audio ran out of Varys's speech 2 times and eased over it/);
    helper?.levels.write("level 0 short 3\n");
    await vi.advanceTimersByTimeAsync(5000);
    expect(logged()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(logged()).toHaveLength(2);
    expect(logged()[1]).toMatch(/^Mac audio ran out of Varys's speech 1 time and eased over it/);
    t.peer.close();
  });

  it("starts the helper again when the Mac's audio devices change, and gives up without the microphone", async () => {
    vi.useFakeTimers();
    const t = setup();
    await devicesChange(t);
    expect(t.helpers).toHaveLength(2);
    expect(t.closed()).toBe(false);
    t.helpers[1]?.exit(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.helpers).toHaveLength(2);
    expect(t.closed()).toBe(true);
    expect(t.lines).toContain("Mac audio is off; using the console page in Chrome instead");
  });

  it("waits before starting again a helper that keeps stopping for a device change before it is ready", async () => {
    vi.useFakeTimers();
    const t = setup();
    // A headset that keeps dropping in and out: each helper stops before it gets going.
    t.helpers[0]?.exit(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.helpers).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.helpers).toHaveLength(2);
    for (let attempt = 0; attempt < 5; attempt++) {
      t.helpers.at(-1)?.exit(3);
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.helpers).toHaveLength(6);
    expect(t.closed()).toBe(true);
    expect(t.lines).toContain("Mac audio keeps stopping; using the console page in Chrome instead");
  });

  it("doesn't ask for System Audio Recording once the Mac's sound came through, nor twice", async () => {
    vi.useFakeTimers();
    const hint =
      "other apps are playing but Varys hears none of it: if music or a video is on, allow " +
      "System Audio Recording for your terminal app";
    const asked = (t: ReturnType<typeof setup>) =>
      t.lines.filter((line) => line.includes("allow System Audio Recording")).length;

    // Music came through before the audio devices changed: the permission is there.
    const heard = setup();
    heard.helpers[0]?.stdout.write(Buffer.from([0x00, 0x00, 0x10, 0x00]));
    await vi.advanceTimersByTimeAsync(0);
    await devicesChange(heard);
    heard.helpers[1]?.stderr.write(`${hint}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(heard)).toBe(0);
    heard.peer.close();

    // Nothing of the Mac ever came through: it is asked for, once however often it restarts.
    const never = setup();
    never.helpers[0]?.stdout.write(Buffer.from([0x05, 0x00, 0x00, 0x00]));
    never.helpers[0]?.stderr.write(`${hint}\n`);
    await vi.advanceTimersByTimeAsync(0);
    await devicesChange(never);
    never.helpers[1]?.stderr.write(`${hint}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked(never)).toBe(1);
    never.peer.close();
  });

  it("tries again when the helper can't start, then falls back to the browser", async () => {
    vi.useFakeTimers();
    const t = setup();
    for (let attempt = 0; attempt < 6; attempt++) {
      const helper = t.helpers.at(-1);
      helper?.fail(Object.assign(new Error("spawn /bin/varys-audio ENOENT"), { code: "ENOENT" }));
      // Node may still report an exit afterwards; it is the same failure, not a second one.
      helper?.exit(1);
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.helpers).toHaveLength(6);
    expect(t.closed()).toBe(true);
    expect(t.lines).toContain("Mac audio could not start: spawn /bin/varys-audio ENOENT");
    expect(t.lines).toContain("Mac audio keeps stopping; using the console page in Chrome instead");
  });

  it("stops trying after it keeps failing", async () => {
    vi.useFakeTimers();
    const t = setup();
    for (let attempt = 0; attempt < 6; attempt++) {
      t.helpers.at(-1)?.exit(9);
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.helpers).toHaveLength(6);
    expect(t.closed()).toBe(true);
  });
});

describe("askMicrophone", () => {
  it("is a yes once the helper hears, and a no when it stops for want of the microphone", async () => {
    const allowed = fakeHelper();
    const kill = vi.spyOn(allowed.process, "kill");
    const yes = askMicrophone("/bin/varys-audio", { spawn: () => allowed.process });
    allowed.stderr.write("ready\n");
    await expect(yes).resolves.toBe(true);
    expect(kill).toHaveBeenCalled();

    const denied = fakeHelper();
    const no = askMicrophone("/bin/varys-audio", { spawn: () => denied.process });
    denied.process.emit("close", 2);
    await expect(no).resolves.toBe(false);

    const broken = fakeHelper();
    const unknown = askMicrophone("/bin/varys-audio", { spawn: () => broken.process });
    broken.process.emit("close", 1);
    await expect(unknown).resolves.toBeUndefined();
  });

  it("stops the question when the caller no longer waits for it", async () => {
    const helper = fakeHelper();
    const stop = new AbortController();
    const asked = askMicrophone("/bin/varys-audio", {
      spawn: () => helper.process,
      signal: stop.signal,
    });
    stop.abort();
    await expect(asked).resolves.toBeUndefined();
  });
});
