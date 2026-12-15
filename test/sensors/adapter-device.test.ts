import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adapterDeviceKind } from "../../src/sensors/adapter-device.js";
import type { DeviceTools } from "../../src/sensors/device-kind.js";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub, type DeviceEvent } from "../../src/sensors/hub.js";

/** A small adapter: says hello, then what it has, a picture and an event, then waits. */
const doorbell = `
import { createInterface } from "node:readline";
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const mode = process.argv[2] ?? "ok";
if (mode === "silent") setInterval(() => {}, 1000);
else write({ type: "hello", protocol: mode === "newer" ? 2 : 1 });
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "rejected") process.exit(0);
  if (message.type !== "welcome") return;
  console.error("using key " + message.settings.token + " for " + message.name);
  write({ type: "status", camera: false, microphone: false, speaker: false, events: ["doorbell_pressed"] });
  const jpeg = Buffer.from([1, 0xff, 0xd8, 0xff, 0xd9]);
  process.stdout.write(JSON.stringify({ type: "binary", bytes: jpeg.length }) + "\\n");
  process.stdout.write(jpeg);
  write({ type: "battery", level: 80 });
  write({ type: "event", name: "doorbell_pressed", data: message.settings.greeting });
  if (mode === "quits") setTimeout(() => process.exit(3), 50);
});
`;

describe("a device that joins through an adapter", () => {
  let dir: string;
  /** The adapter programs a test started: Windows keeps their folder until they have exited. */
  let programs: ChildProcess[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-adapter-device-"));
    programs = [];
  });
  afterEach(async () => {
    await Promise.all(programs.map(exited));
    await rm(dir, { recursive: true, force: true });
  });

  async function adapter(mode = "ok") {
    const folder = join(dir, "doorbell");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "main.mjs"), doorbell);
    await writeFile(
      join(folder, "adapter.json"),
      JSON.stringify({
        name: "doorbell",
        version: "0.1.0",
        about: "A test doorbell.",
        protocol: 1,
        run: ["node", "main.mjs", mode],
        settings: {
          token: { about: "Its key.", secret: true, required: true },
          greeting: { about: "What it says.", default: "ding" },
        },
      }),
    );
  }

  function start(entry: Record<string, unknown>, tools: Partial<DeviceTools> = {}) {
    const hub = createSensorHub();
    const lines: string[] = [];
    const events: [string, DeviceEvent][] = [];
    hub.onEvent((id, event) => events.push([id, event]));
    const running = startAddedDevices(
      { adapters: [{ name: "Front door", adapter: "doorbell", ...entry }] },
      hub,
      {
        log: (line) => lines.push(line),
        adapterFolders: [dir],
        retryMs: 20,
        helloMs: 300,
        spawn: ((...args: Parameters<typeof spawnProcess>) => {
          const program = spawnProcess(...args);
          programs.push(program);
          return program;
        }) as typeof spawnProcess,
        ...tools,
      },
      [adapterDeviceKind],
    );
    return { hub, lines, events, running };
  }

  it("says hello, gets its settings, and sends what it has, its picture and its events", async () => {
    await adapter();
    const { hub, lines, events, running } = start({ token: "s3cret-key" });
    try {
      await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 5000 });
      expect(events[0]).toEqual(["adapter-front-door", { name: "doorbell_pressed", data: "ding" }]);
      expect(hub.status("adapter-front-door")?.events).toEqual(["doorbell_pressed"]);
      expect([...(await hub.frameSource.latestFrame("adapter-front-door"))]).toEqual([
        0xff, 0xd8, 0xff, 0xd9,
      ]);
      // Its secret stays out of the log, and a message of a kind Varys doesn't know is skipped.
      await vi.waitFor(() => expect(lines).toContain("Front door: using key *** for Front door"));
      expect(lines.join("\n")).not.toContain("s3cret-key");
      expect(lines.join("\n")).not.toContain("can't read");
    } finally {
      running.close();
    }
  });

  it("starts it again when it stops", async () => {
    await adapter("quits");
    const { events, lines, running } = start({ token: "s3cret-key" });
    try {
      await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
      expect(lines.some((line) => line.startsWith("Front door: lost its adapter"))).toBe(true);
    } finally {
      running.close();
    }
  });

  it("finds an adapter put in its folder after the device was added", async () => {
    const { events, lines, running } = start({ token: "s3cret-key" });
    try {
      await vi.waitFor(() => expect(lines.join("\n")).toContain("no adapter called doorbell"));
      await adapter();
      await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 5000 });
      expect(lines.filter((line) => line.includes("no adapter called"))).toHaveLength(1);
    } finally {
      running.close();
    }
  });

  it("tries one that stops right after its hello less and less often", async () => {
    await adapter();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // Each start says hello, then stops at once, as one whose port is taken does.
      const starts: number[] = [];
      let open = false;
      const spawn = (() => {
        starts.push(Date.now());
        open = true;
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exitCode: null as number | null,
          signalCode: null,
          kill: () => true,
        });
        setImmediate(() => {
          child.stdout.write(`${JSON.stringify({ type: "hello", protocol: 1 })}\n`);
          setImmediate(() => {
            child.exitCode = 1;
            open = false;
            child.emit("close", 1, null);
          });
        });
        return child as unknown as ChildProcess;
      }) as unknown as typeof spawnProcess;
      const { running } = start({ token: "s3cret-key" }, { spawn });
      try {
        for (let tries = 1; tries <= 5; tries++) {
          // Stopped, with only the wait before the next start left.
          await until(() => starts.length === tries && !open && vi.getTimerCount() === 1);
          vi.advanceTimersToNextTimer();
        }
        await until(() => starts.length === 6);
        const waits = starts.slice(1).map((at, index) => at - (starts[index] as number));
        expect(waits).toEqual([20, 40, 80, 160, 320]);
      } finally {
        running.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("says once that its program isn't installed, and doesn't try it again", async () => {
    await adapter();
    const manifest = join(dir, "doorbell", "adapter.json");
    const json = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...json, run: ["varys-no-such-program"] }));
    let starts = 0;
    const spawn = ((...args: Parameters<typeof spawnProcess>) => {
      starts += 1;
      return spawnProcess(...args);
    }) as typeof spawnProcess;
    const { lines, running } = start({ token: "s3cret-key" }, { spawn });
    try {
      await vi.waitFor(() =>
        expect(lines).toContain(
          "Front door: varys-no-such-program isn't installed, or isn't on the PATH; install it and start Varys again",
        ),
      );
      // With a first wait of 20 ms, it would have been tried several times by now.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(starts).toBe(1);
      expect(lines.filter((line) => line.includes("varys-no-such-program"))).toHaveLength(1);
    } finally {
      running.close();
    }
  });

  it("says what is missing, and doesn't start one that can't work", async () => {
    await adapter();
    const missing = start({});
    await vi.waitFor(() => expect(missing.lines.join("\n")).toContain("needs --token"));
    missing.running.close();

    await adapter("newer");
    const newer = start({ token: "s3cret-key" });
    await vi.waitFor(() =>
      expect(newer.lines.join("\n")).toContain("speaks device protocol 2; update Varys"),
    );
    newer.running.close();

    await adapter("silent");
    const silent = start({ token: "s3cret-key" });
    await vi.waitFor(() =>
      expect(silent.lines.join("\n")).toContain("didn't say hello within 0.3 seconds"),
    );
    silent.running.close();
  });
});

/** Waits, in real time, for what a fake program and the files it reads do. */
async function until(ready: () => boolean): Promise<void> {
  const by = performance.now() + 5000;
  while (!ready() && performance.now() < by) await new Promise((done) => setImmediate(done));
  expect(ready()).toBe(true);
}

/** Resolves once a program has exited, at once for one that never started. */
function exited(program: ChildProcess): Promise<void> {
  if (program.pid === undefined || program.exitCode !== null || program.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => program.once("exit", () => resolve()));
}
