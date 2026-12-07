import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adapterDeviceKind } from "../../src/sensors/adapter-device.js";
import { shippedAdaptersFolder } from "../../src/sensors/adapters.js";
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
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-adapter-device-"));
  });
  afterEach(async () => {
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

  function start(entry: Record<string, unknown>) {
    const hub = createSensorHub();
    const lines: string[] = [];
    const events: [string, DeviceEvent][] = [];
    hub.onEvent((id, event) => events.push([id, event]));
    const running = startAddedDevices(
      { adapters: [{ name: "Front door", adapter: "doorbell", ...entry }] },
      hub,
      { log: (line) => lines.push(line), adapterFolders: [dir], retryMs: 20, helloMs: 300 },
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
    await adapter("quits");
    const { events, running } = start({ token: "s3cret-key" });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      // With waits of 20, 40, 80, 160, 320 and 640 ms, it can't start more than seven times.
      expect(events.length).toBeGreaterThanOrEqual(3);
      expect(events.length).toBeLessThanOrEqual(7);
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

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function post(port: number, path: string, token: string, body: Buffer, type: string) {
  return new Promise<number>((resolve, reject) => {
    const sent = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": type },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

describe("the webhook adapter Varys ships", () => {
  it("turns a call to its address into an event with its picture", async () => {
    const hub = createSensorHub();
    const events: DeviceEvent[] = [];
    hub.onEvent((_id, event) => events.push(event));
    const port = await freePort();
    const running = startAddedDevices(
      {
        adapters: [
          {
            name: "Front door",
            adapter: "webhook",
            token: "a-long-test-token",
            port,
            events: ["doorbell_pressed"],
          },
        ],
      },
      hub,
      { log() {}, adapterFolders: [shippedAdaptersFolder()], retryMs: 50 },
      [adapterDeviceKind],
    );
    try {
      await vi.waitFor(
        () => expect(hub.status("adapter-front-door")?.events).toEqual(["doorbell_pressed"]),
        { timeout: 5000 },
      );
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      expect(await post(port, "/event/doorbell_pressed", "wrong", jpeg, "image/jpeg")).toBe(401);
      expect(
        await post(port, "/event/doorbell_pressed", "a-long-test-token", jpeg, "image/jpeg"),
      ).toBe(202);
      await vi.waitFor(() => expect(events).toEqual([{ name: "doorbell_pressed" }]));
      expect([...(await hub.frameSource.latestFrame("adapter-front-door"))]).toEqual([...jpeg]);
    } finally {
      running.close();
    }
  });
});
