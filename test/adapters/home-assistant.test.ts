import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { adapterDeviceKind } from "../../src/sensors/adapter-device.js";
import { shippedAdaptersFolder } from "../../src/sensors/adapters.js";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub, type DeviceEvent } from "../../src/sensors/hub.js";

// The Home Assistant adapter as Varys runs it: a program speaking device protocol 1 on its
// input and output, here against a pretend Home Assistant on this computer.

const folder = fileURLToPath(new URL("../../adapters/home-assistant/", import.meta.url));
const token = "test-token";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

type Message = Record<string, unknown>;

interface FakeHome {
  url: string;
  /** Every message the adapter sent, in order. */
  received: Message[];
  /** Sends a change to the adapter's subscription, as `subscribe_entities` does. */
  change(entityId: string, diff: Message): void;
  /** Drops the adapter's connection, as Home Assistant does when it restarts. */
  drop(): void;
  close(): Promise<void>;
  /** The entities `subscribe_entities` answers with first, in its compressed form. */
  states: Record<string, Message>;
  /** Whether the version this pretends to be refuses `include` in `subscribe_entities`. */
  old: boolean;
  pictures: number;
  /** Whether it stops answering pings, as a computer that is gone does. */
  silent: boolean;
}

async function fakeHome(states: Record<string, Message>): Promise<FakeHome> {
  let socket: WebSocket | undefined;
  let subscription = 0;
  const http: Server = createServer((request, response) => {
    if (request.url?.startsWith("/api/camera_proxy/camera.front_door") !== true) {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    home.pictures += 1;
    response.writeHead(200, { "content-type": "image/jpeg" }).end(jpeg);
  });
  const sockets = new WebSocketServer({ server: http, path: "/api/websocket" });
  sockets.on("connection", (connected) => {
    socket = connected;
    connected.send(JSON.stringify({ type: "auth_required", ha_version: "2026.12.0" }));
    connected.on("message", (data) => {
      const message = JSON.parse(String(data)) as Message;
      home.received.push(message);
      if (message.type === "auth") {
        const ok = message.access_token === token;
        connected.send(JSON.stringify({ type: ok ? "auth_ok" : "auth_invalid", message: "no" }));
        if (!ok) connected.close();
      } else if (message.type === "subscribe_entities") {
        if (home.old && message.include !== undefined) {
          connected.send(
            JSON.stringify({ id: message.id, type: "result", success: false, error: {} }),
          );
          return;
        }
        subscription = message.id as number;
        connected.send(JSON.stringify({ id: subscription, type: "result", success: true }));
        connected.send(
          JSON.stringify({ id: subscription, type: "event", event: { a: home.states } }),
        );
      } else if (message.type === "ping" && !home.silent) {
        connected.send(JSON.stringify({ id: message.id, type: "pong" }));
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const home: FakeHome = {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    received: [],
    states,
    old: false,
    pictures: 0,
    silent: false,
    change(entityId, diff) {
      socket?.send(
        JSON.stringify({ id: subscription, type: "event", event: { c: { [entityId]: diff } } }),
      );
    },
    drop() {
      socket?.terminate();
    },
    async close() {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      await new Promise((resolve) => http.close(resolve));
    },
  };
  return home;
}

interface Adapter {
  /** What the adapter sent Varys, a picture as `{ type: "frame", bytes }`. */
  sent: Message[];
  log: string[];
  next(type: string, after?: number): Promise<Message>;
  exited: Promise<number | null>;
  child: ChildProcessWithoutNullStreams;
}

const running: { close(): unknown }[] = [];

afterEach(async () => {
  for (const item of running.splice(0)) await item.close();
});

function startAdapter(settings: Message, env: Record<string, string> = {}): Adapter {
  const child = spawn(process.execPath, ["main.mjs"], {
    cwd: folder,
    // It tries again after 50 ms rather than a second, so tests of coming back are quick.
    env: { ...process.env, VARYS_TEST_RETRY_MS: "50", ...env },
  });
  const sent: Message[] = [];
  const log: string[] = [];
  let buffer = Buffer.alloc(0);
  let waitingFor = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (waitingFor > 0) {
        if (buffer.length < waitingFor) return;
        sent.push({ type: "frame", bytes: buffer.subarray(0, waitingFor) });
        buffer = buffer.subarray(waitingFor);
        waitingFor = 0;
        continue;
      }
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const message = JSON.parse(buffer.subarray(0, end).toString()) as Message;
      buffer = buffer.subarray(end + 1);
      if (message.type === "binary") {
        waitingFor = message.bytes as number;
        continue;
      }
      sent.push(message);
      if (message.type === "hello") {
        child.stdin.write(
          `${JSON.stringify({ type: "welcome", protocol: 1, deviceId: "adapter-front-door", name: "Front door", settings })}\n`,
        );
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    log.push(...chunk.toString().trim().split("\n"));
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  running.push({
    close: async () => {
      child.stdin.end();
      await exited;
    },
  });
  return {
    sent,
    log,
    exited,
    child,
    next: (type, after = 0) =>
      waitUntil(() => sent.slice(after).find((message) => message.type === type)),
  };
}

async function waitUntil<T>(found: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = found();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const doorbell = {
  s: "2026-12-01T10:00:00.000+00:00",
  a: { device_class: "doorbell", event_type: "ring", friendly_name: "Front door ding" },
};
const frontDoor = { s: "off", a: { device_class: "door", friendly_name: "Front door" } };
const anna = { s: "home", a: { friendly_name: "Anna" } };
const now = () => new Date().toISOString();

async function started(
  states: Record<string, Message>,
  settings: Message = {},
  env: Record<string, string> = {},
) {
  const home = await fakeHome(states);
  running.push(home);
  const adapter = startAdapter({ url: home.url, token, ...settings }, env);
  await adapter.next("status");
  return { home, adapter };
}

describe("Home Assistant adapter", () => {
  it("logs in, asks only for the domains that send events, and says what it may send", async () => {
    const { home, adapter } = await started({
      "event.front_door_ding": doorbell,
      "binary_sensor.front_door": frontDoor,
      "person.anna": anna,
    });
    expect(adapter.sent[0]).toEqual({ type: "hello", protocol: 1 });
    expect(home.received[0]).toEqual({ type: "auth", access_token: token });
    expect(home.received[1]).toMatchObject({
      type: "subscribe_entities",
      include: { domains: ["binary_sensor", "cover", "event", "lock", "person"] },
    });
    expect(await adapter.next("status")).toEqual({
      type: "status",
      camera: false,
      microphone: false,
      speaker: false,
      events: ["came_home", "door_closed", "door_opened", "doorbell_pressed", "left_home"],
    });
  });

  it("sends the doorbell with the camera's picture just before it", async () => {
    const { home, adapter } = await started(
      { "event.front_door_ding": doorbell },
      { camera: "camera.front_door" },
    );
    const before = adapter.sent.length;
    home.change("event.front_door_ding", { "+": { s: now(), a: { event_type: "ring" } } });
    const event = await adapter.next("event", before);
    expect(event).toEqual({
      type: "event",
      name: "doorbell_pressed",
      data: "Front door ding: ring (event.front_door_ding)",
    });
    const frame = adapter.sent[adapter.sent.indexOf(event) - 1];
    expect(frame).toEqual({ type: "frame", bytes: Buffer.concat([Buffer.from([1]), jpeg]) });
    expect(home.pictures).toBe(1);
  });

  it("tells doors, locks and people coming and going, and nothing that is only settling", async () => {
    const { home, adapter } = await started({
      "binary_sensor.front_door": frontDoor,
      "binary_sensor.hall_motion": { s: "unavailable", a: { device_class: "motion" } },
      "lock.back_door": { s: "locked", a: { friendly_name: "Back door" } },
      "person.anna": anna,
      "event.front_door_ding": doorbell,
    });
    const before = adapter.sent.length;
    // Back from unavailable, and a doorbell's old event coming back: neither is news.
    home.change("binary_sensor.hall_motion", { "+": { s: "on" } });
    home.change("event.front_door_ding", { "+": { s: "2026-12-01T11:00:00.000+00:00" } });
    home.change("binary_sensor.front_door", { "+": { s: "on" } });
    home.change("lock.back_door", { "+": { s: "unlocked" } });
    home.change("person.anna", { "+": { s: "work" } });
    home.change("binary_sensor.front_door", { "+": { s: "off" } });
    await waitUntil(() => (adapter.sent.length - before >= 4 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(adapter.sent.slice(before)).toEqual([
      { type: "event", name: "door_opened", data: "Front door (binary_sensor.front_door)" },
      { type: "event", name: "unlocked", data: "Back door (lock.back_door)" },
      { type: "event", name: "left_home", data: "Anna (person.anna)" },
      { type: "event", name: "door_closed", data: "Front door (binary_sensor.front_door)" },
    ]);
  });

  it("sends a doorbell's first event ever, timed by Home Assistant's clock", async () => {
    const { home, adapter } = await started({
      "event.front_door_ding": { ...doorbell, s: "unknown" },
      "event.back_door_ding": doorbell,
    });
    const before = adapter.sent.length;
    home.change("event.front_door_ding", { "+": { s: now() } });
    // Home Assistant's clock ten minutes behind this computer's.
    const behind = Date.now() - 10 * 60_000;
    const at = new Date(behind).toISOString();
    home.change("event.back_door_ding", { "+": { s: at, lc: behind / 1000 } });
    await waitUntil(() => (adapter.sent.length - before >= 2 ? true : undefined));
    expect(adapter.sent.slice(before).map((message) => message.name)).toEqual([
      "doorbell_pressed",
      "doorbell_pressed",
    ]);
  });

  it("still sends the event when the camera has no picture", async () => {
    const { home, adapter } = await started(
      { "event.front_door_ding": doorbell },
      { camera: "camera.porch" },
    );
    const before = adapter.sent.length;
    home.change("event.front_door_ding", { "+": { s: now() } });
    expect(await adapter.next("event", before)).toMatchObject({ name: "doorbell_pressed" });
    expect(adapter.sent.slice(before).map((message) => message.type)).toEqual(["event"]);
    expect(adapter.log).toEqual(["No picture from camera.porch: Home Assistant said 404"]);
  });

  it("takes an address copied from the browser, with a page in it", async () => {
    const home = await fakeHome({ "binary_sensor.front_door": frontDoor });
    running.push(home);
    const adapter = startAdapter({ url: `${home.url}/lovelace/0`, token });
    expect(await adapter.next("status")).toMatchObject({ events: ["door_closed", "door_opened"] });
  });

  it("starts over when Home Assistant stops answering", async () => {
    const { home, adapter } = await started(
      { "binary_sensor.front_door": frontDoor },
      {},
      { VARYS_TEST_PING_MS: "100" },
    );
    home.silent = true;
    await waitUntil(() => adapter.log.find((line) => line === "Home Assistant stopped answering"));
    home.silent = false;
    await waitUntil(() =>
      home.received.filter((m) => m.type === "auth").length === 2 ? true : undefined,
    );
    await waitUntil(() => adapter.log.find((line) => line === "Home Assistant is back"));
    expect(adapter.log).toEqual(["Home Assistant stopped answering", "Home Assistant is back"]);
  });

  it("keeps to the entities the device is for", async () => {
    const { home, adapter } = await started(
      {
        "binary_sensor.front_door": frontDoor,
        "binary_sensor.back_door": {
          s: "off",
          a: { device_class: "door", friendly_name: "Back door" },
        },
      },
      { entities: "binary_sensor.back_*" },
    );
    const before = adapter.sent.length;
    home.change("binary_sensor.front_door", { "+": { s: "on" } });
    home.change("binary_sensor.back_door", { "+": { s: "on" } });
    expect(await adapter.next("event", before)).toMatchObject({
      data: "Back door (binary_sensor.back_door)",
    });
    expect(adapter.sent.slice(before)).toHaveLength(1);
  });

  it("comes back after Home Assistant restarts, without taking its states for news", async () => {
    const { home, adapter } = await started({ "binary_sensor.front_door": frontDoor });
    home.drop();
    await waitUntil(() =>
      home.received.filter((m) => m.type === "auth").length === 2 ? true : undefined,
    );
    await waitUntil(() =>
      home.received.filter((m) => m.type === "subscribe_entities").length === 2 ? true : undefined,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = adapter.sent.length;
    home.change("binary_sensor.front_door", { "+": { s: "on" } });
    expect(await adapter.next("event", before)).toMatchObject({ name: "door_opened" });
    expect(adapter.sent.filter((m) => m.type === "event")).toHaveLength(1);
  });

  it("asks an older Home Assistant for every state when it can't filter them", async () => {
    const home = await fakeHome({ "binary_sensor.front_door": frontDoor });
    home.old = true;
    running.push(home);
    const adapter = startAdapter({ url: home.url, token });
    expect(await adapter.next("status")).toMatchObject({ events: ["door_closed", "door_opened"] });
    const asks = home.received.filter((message) => message.type === "subscribe_entities");
    expect(asks.map((ask) => ask.include)).toEqual([expect.anything(), undefined]);
  });

  it("says once that the token is wrong, and keeps the token out of the log", async () => {
    const home = await fakeHome({});
    running.push(home);
    const adapter = startAdapter({ url: home.url, token: "wrong-token" });
    await waitUntil(() => adapter.log.find((line) => line.includes("token")));
    // It doesn't try again: each try is a failed login Home Assistant tells the user about.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(home.received.filter((message) => message.type === "auth")).toHaveLength(1);
    expect(adapter.log).toEqual([
      "Home Assistant didn't accept the token: make a new one in its profile, Security",
    ]);
    expect(adapter.log.join("\n")).not.toContain("wrong-token");
  });

  it("stops at once, saying why, without a token", async () => {
    const adapter = startAdapter({ url: "http://127.0.0.1:1" });
    expect(await adapter.exited).toBe(1);
    expect(adapter.log.at(-1)).toBe(
      "token is missing: make one in Home Assistant's profile, under Security",
    );
  });

  it("is a device Varys runs as it ships, with its picture and its events", async () => {
    const home = await fakeHome({ "event.front_door_ding": doorbell });
    running.push(home);
    const hub = createSensorHub();
    const events: [string, DeviceEvent][] = [];
    hub.onEvent((id, event) => events.push([id, event]));
    const lines: string[] = [];
    const devices = startAddedDevices(
      {
        adapters: [
          {
            name: "Front door",
            adapter: "home-assistant",
            url: home.url,
            token,
            camera: "camera.front_door",
          },
        ],
      },
      hub,
      { log: (line) => lines.push(line), adapterFolders: [shippedAdaptersFolder()] },
      [adapterDeviceKind],
    );
    running.push(devices);
    await vi.waitFor(
      () => expect(hub.status("adapter-front-door")?.events).toEqual(["doorbell_pressed"]),
      { timeout: 5000 },
    );
    home.change("event.front_door_ding", { "+": { s: now() } });
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 5000 });
    expect(events[0]).toEqual([
      "adapter-front-door",
      { name: "doorbell_pressed", data: "Front door ding: ring (event.front_door_ding)" },
    ]);
    expect([...(await hub.frameSource.latestFrame("adapter-front-door"))]).toEqual([...jpeg]);
    expect(lines.join("\n")).not.toContain(token);
  });
});
