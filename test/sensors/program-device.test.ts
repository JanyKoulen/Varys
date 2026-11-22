import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jpeg from "jpeg-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub } from "../../src/sensors/hub.js";
import { programDeviceEntry, programDeviceKind } from "../../src/sensors/program-device.js";
import { splitCommand } from "../../src/sensors/program-runner.js";
import { audioStreamOf } from "../fakes.js";

// The programs are small Node scripts, so the tests run the same on every computer.
const node = process.execPath;

/** A microphone program: writes `value` as 16 kHz samples, 20 ms at a time, until stopped. */
function microphone(value: number): string[] {
  return [
    node,
    "-e",
    `const b = Buffer.alloc(640); for (let i = 0; i < 320; i++) b.writeInt16LE(${value}, i * 2);
     setInterval(() => process.stdout.write(b), 20);`,
  ];
}

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "varys-program-"));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

function start(entry: Record<string, unknown>, lines: string[] = []) {
  const hub = createSensorHub();
  const running = startAddedDevices(
    { programs: [programDeviceEntry.parse({ name: "Garden", ...entry })] },
    hub,
    { log: (line) => lines.push(line), retryMs: 20 },
    [programDeviceKind],
  );
  return { hub, running, lines, id: "program-garden" };
}

describe("a program's command", () => {
  it("splits at spaces, keeping what is in quotes together", () => {
    expect(splitCommand("arecord -r 16000 -c 1 -f S16_LE -t raw")).toEqual([
      "arecord",
      "-r",
      "16000",
      "-c",
      "1",
      "-f",
      "S16_LE",
      "-t",
      "raw",
    ]);
    expect(splitCommand(`paplay --device="My speaker" 'a b' "say \\"hi\\""`)).toEqual([
      "paplay",
      "--device=My speaker",
      "a b",
      'say "hi"',
    ]);
    expect(splitCommand("C:\\Tools\\ffmpeg.exe -i x")).toEqual([
      "C:\\Tools\\ffmpeg.exe",
      "-i",
      "x",
    ]);
  });

  it("must name a program, with its quotes closed", () => {
    expect(splitCommand("")).toBeUndefined();
    expect(splitCommand("aplay 'open")).toBeUndefined();
    expect(programDeviceEntry.safeParse({ name: "Mic", microphone: "aplay 'open" }).success).toBe(
      false,
    );
    expect(programDeviceEntry.safeParse({ name: "Mic" }).success).toBe(false);
    expect(programDeviceEntry.safeParse({ name: "Mic", microphone: ["parec"] }).success).toBe(true);
    expect(
      programDeviceEntry.safeParse({ name: "Mic", microphone: "parec", sampleRate: 4000 }).success,
    ).toBe(false);
  });
});

describe("a program as a microphone", () => {
  it("is heard, and is a microphone only while its program records", async () => {
    const { hub, running, lines, id } = start({ microphone: microphone(1000) });
    const heard: Int16Array[] = [];
    hub.audioSource.onAudio(id, (samples) => heard.push(samples));
    await expect.poll(() => hub.status(id)?.microphone).toBe(true);
    expect(hub.status(id)).toEqual({ camera: false, microphone: true, speaker: false });
    await expect.poll(() => heard.length).toBeGreaterThan(1);
    const last = heard.at(-1) ?? new Int16Array(0);
    expect(Math.abs((last[last.length >> 1] ?? 0) - 1000)).toBeLessThan(20);
    expect(lines).toContain("Garden: microphone on");
    running.close();
  });

  it("starts its program again when it stops, and says so once", async () => {
    const { hub, running, lines, id } = start({
      microphone: [
        node,
        "-e",
        "process.stdout.write(Buffer.alloc(640)); console.error('device busy'); setTimeout(() => process.exit(1), 30)",
      ],
    });
    await expect
      .poll(() => lines.filter((line) => line.includes("lost its microphone")).length)
      .toBe(1);
    expect(lines).toContain("Garden: lost its microphone (device busy); trying again");
    await expect
      .poll(() => lines.filter((line) => line.includes("is back")).length)
      .toBeGreaterThan(0);
    expect(hub.status(id)).toBeDefined();
    running.close();
  });

  it("leaves passwords in its arguments out of the log", async () => {
    const { running, lines } = start({
      microphone: [
        node,
        "-e",
        "console.error('rtsp://admin:hunter2@192.168.1.20/stream: refused'); process.exit(1)",
        "rtsp://admin:hunter2@192.168.1.20/stream",
      ],
    });
    await expect.poll(() => lines.length).toBeGreaterThan(0);
    expect(lines[0]).toContain("refused");
    expect(lines.join("\n")).not.toContain("hunter2");
    running.close();
  });

  it("says once when its program isn't installed, and doesn't try again", async () => {
    const { running, lines } = start({ microphone: "no-such-program-for-varys -r 16000" });
    await expect.poll(() => lines.length).toBe(1);
    expect(lines[0]).toBe(
      "Garden: no-such-program-for-varys isn't installed, or isn't on the PATH; install it and start Varys again",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lines).toHaveLength(1);
    running.close();
  });
});

describe("a program as a speaker", () => {
  it("plays each line at its own rate, and the line has played when the program ends", async () => {
    const out = join(folder, "played.raw");
    const { hub, running, id } = start({
      speaker: [
        node,
        "-e",
        `process.stdin.pipe(require("fs").createWriteStream(${JSON.stringify(out)}))`,
      ],
      sampleRate: 8000,
    });
    expect(hub.status(id)).toEqual({ camera: false, microphone: false, speaker: true });
    // A second of speech at 24 kHz is a second at 8 kHz: 8000 samples, 16000 bytes.
    const line = { sampleRate: 24_000, channels: 1, samples: new Int16Array(24_000).fill(5000) };
    await hub.audioSink.play(id, audioStreamOf([line]));
    const played = await readFile(out);
    expect(Math.abs(played.length - 16_000)).toBeLessThan(16);
    expect(played.readInt16LE(4000)).toBe(5000);
    running.close();
  });

  it("stops at once when Varys stops talking", async () => {
    const { hub, running, id } = start({ speaker: [node, "-e", "process.stdin.resume()"] });
    const stop = new AbortController();
    const line = { sampleRate: 16_000, channels: 1, samples: new Int16Array(1600) };
    const playing = hub.audioSink.play(id, audioStreamOf([line]), stop.signal);
    setTimeout(() => stop.abort(), 100);
    const started = Date.now();
    await playing;
    expect(Date.now() - started).toBeLessThan(2000);
    running.close();
  });

  it("fails the line with what the program said when it can't play", async () => {
    const lines: string[] = [];
    const { hub, running, id } = start(
      { speaker: [node, "-e", "console.error('no such sink'); process.exit(1)"] },
      lines,
    );
    const line = { sampleRate: 16_000, channels: 1, samples: new Int16Array(160) };
    await expect(hub.audioSink.play(id, audioStreamOf([line]))).rejects.toThrow(/no such sink/);
    await expect(hub.audioSink.play(id, audioStreamOf([line]))).rejects.toThrow(/no such sink/);
    expect(lines).toEqual(["Garden: its speaker program failed (no such sink)"]);
    running.close();
  });

  it("keeps the device's own microphone from hearing it", async () => {
    const { hub, running, id } = start({
      microphone: microphone(3000),
      speaker: [
        node,
        "-e",
        "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 300))",
      ],
    });
    const heard: Int16Array[] = [];
    hub.audioSource.onAudio(id, (samples) => heard.push(samples));
    await expect.poll(() => heard.length).toBeGreaterThan(0);
    const line = { sampleRate: 16_000, channels: 1, samples: new Int16Array(160) };
    const playing = hub.audioSink.play(id, audioStreamOf([line]));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const during = heard.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(heard.slice(during).every((piece) => piece.every((sample) => sample === 0))).toBe(true);
    await playing;
    running.close();
  });
});

describe("a program as a camera", () => {
  it("gives Varys each picture it writes", async () => {
    const picture = jpeg.encode(
      { data: Buffer.alloc(8 * 8 * 4, 99), width: 8, height: 8 },
      80,
    ).data;
    const { hub, running, id } = start({
      camera: [
        node,
        "-e",
        `const p = Buffer.from(${JSON.stringify(Buffer.from(picture).toString("base64"))}, "base64");
         setInterval(() => process.stdout.write(p), 50);`,
      ],
    });
    await expect.poll(() => hub.status(id)?.camera).toBe(true);
    await expect.poll(() => hub.frameStats(id)?.framesPerSecond).toBeGreaterThan(0);
    const frame = await hub.frameSource.latestFrame(id);
    expect(Buffer.from(frame).equals(Buffer.from(picture))).toBe(true);
    running.close();
  });
});
