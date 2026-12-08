import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { AudioPeer } from "../../src/sensors/call-audio.js";
import { createSensorHub } from "../../src/sensors/hub.js";
import { CLOSE_TIMED_OUT } from "../../src/sensors/protocol.js";
import { openDeviceStore } from "../../src/server/devices.js";
import { createPairingTokens } from "../../src/server/pairing.js";
import { createSensorChannel } from "../../src/server/sensor-channel.js";

/** Just enough of a phone's socket: it takes messages and can hang up. */
function phoneSocket() {
  const sent: Record<string, unknown>[] = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    closeCode: undefined as number | undefined,
    sent,
    send: (data: string) => sent.push(JSON.parse(data) as Record<string, unknown>),
    close(code?: number) {
      if (socket.readyState === 3) return;
      socket.readyState = 3;
      socket.closeCode = code;
      socket.emit("close");
    },
  });
  return socket;
}

describe("pairing a phone over the sensor socket", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-sensor-channel-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("forgets a phone that left before it got its token, so it never shows as paired", async () => {
    const devices = await openDeviceStore(join(dir, "devices.json"));
    const pairing = createPairingTokens();
    const channel = createSensorChannel({
      devices,
      pairing,
      hub: createSensorHub(),
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: () => {},
    });
    const socket = phoneSocket();
    const request = {
      socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.30" }),
      headers: {},
    };
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);

    const { token } = pairing.create();
    const pair = { type: "pair", pairingToken: token, name: "Sam's phone" };
    socket.emit("message", Buffer.from(JSON.stringify(pair)), false);
    // Its Wi-Fi drops while Varys is still saving the new device.
    socket.close();
    await devices.flush();
    await new Promise((resolve) => setImmediate(resolve));
    await devices.flush();

    expect(devices.list()).toEqual([]);
    expect((await openDeviceStore(join(dir, "devices.json"))).list()).toEqual([]);
  });

  it("lets a phone whose hello came too late connect again, rather than rejecting it", async () => {
    const channel = createSensorChannel({
      devices: await openDeviceStore(join(dir, "devices.json")),
      pairing: createPairingTokens(),
      hub: createSensorHub(),
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: () => {},
      authTimeoutMs: 10,
    });
    const socket = phoneSocket();
    const request = {
      socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.30" }),
      headers: {},
    };
    // The phone locked right after its socket opened; its page sends hello when it wakes.
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The phone's page gives up for good on a rejection, and tries again on this one.
    expect(socket.closeCode).toBe(CLOSE_TIMED_OUT);
  });

  it("lets only a few sockets from one address wait to pair at once", async () => {
    const pairing = createPairingTokens();
    const channel = createSensorChannel({
      devices: await openDeviceStore(join(dir, "devices.json")),
      pairing,
      hub: createSensorHub(),
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: () => {},
      waitingPerAddress: 2,
      waitingInAll: 3,
    });
    const open = (remoteAddress: string) => {
      const socket = phoneSocket();
      const request = { socket: Object.assign(new EventEmitter(), { remoteAddress }), headers: {} };
      channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
      return socket;
    };
    const [first, second] = [open("192.168.1.66"), open("192.168.1.66")];
    // A third from the same computer is turned away, as a hello that came too late is.
    expect(open("192.168.1.66").closeCode).toBe(CLOSE_TIMED_OUT);
    const phone = open("192.168.1.30");
    expect(phone.closeCode).toBeUndefined();
    // Three wait in all: even another address waits its turn.
    expect(open("192.168.1.31").closeCode).toBe(CLOSE_TIMED_OUT);

    // One that hangs up, and one that pairs, make room again.
    first?.close();
    const { token } = pairing.create();
    phone.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "pair", pairingToken: token, name: "Sam's phone" })),
      false,
    );
    await vi.waitFor(() => expect(phone.sent[0]?.type).toBe("paired"));
    expect(open("192.168.1.66").closeCode).toBeUndefined();
    expect(open("192.168.1.31").closeCode).toBeUndefined();
    expect(second?.closeCode).toBeUndefined();
    second?.close();
  });

  it("keeps a phone's name and place when it pairs again at this computer's new address", async () => {
    const devices = await openDeviceStore(join(dir, "devices.json"));
    const pairing = createPairingTokens();
    const lines: string[] = [];
    const channel = createSensorChannel({
      devices,
      pairing,
      hub: createSensorHub(),
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: (line) => lines.push(line),
    });
    /** The phone pairs, reaching Varys at `host`, and returns what Varys sent it. */
    const pairAt = async (host: string) => {
      const socket = phoneSocket();
      const request = {
        socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.30" }),
        headers: { host: `${host}:8443` },
      };
      channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
      const pair = { type: "pair", pairingToken: pairing.create().token, name: "iPhone" };
      socket.emit("message", Buffer.from(JSON.stringify(pair)), false);
      await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("paired"));
      await devices.flush();
      return { socket, paired: socket.sent.at(-1) as { deviceId: string; deviceToken: string } };
    };

    const first = await pairAt("192.168.1.20");
    first.socket.close();
    await devices.flush();
    // The laptop got another address; the phone's page there has no token, so it pairs again.
    const again = await pairAt("192.168.1.42");

    expect(again.paired.deviceId).toBe(first.paired.deviceId);
    expect(devices.list().map((device) => device.name)).toEqual(["iPhone"]);
    expect(devices.authenticate(first.paired.deviceToken)).toBeUndefined();
    expect(lines).toContain("iPhone paired again at this computer's new address");

    // A second phone of the same name at the same address is another phone.
    const other = await pairAt("192.168.1.42");
    expect(other.paired.deviceId).not.toBe(first.paired.deviceId);
    expect(devices.list().map((device) => device.name)).toEqual(["iPhone", "iPhone 2"]);
  });

  it("pairs a second phone of the same name on the computer's .local name as a new phone, while the first is away", async () => {
    const devices = await openDeviceStore(join(dir, "devices.json"));
    const pairing = createPairingTokens();
    const channel = createSensorChannel({
      devices,
      pairing,
      hub: createSensorHub(),
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: () => {},
      // The computer still has the address the first phone paired on.
      ownHosts: () => ["localhost", "anns-mac.local", "192.168.1.20"],
    });
    const pairAt = async (host: string) => {
      const socket = phoneSocket();
      const request = {
        socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.30" }),
        headers: { host: `${host}:8443` },
      };
      channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
      const pair = { type: "pair", pairingToken: pairing.create().token, name: "iPhone" };
      socket.emit("message", Buffer.from(JSON.stringify(pair)), false);
      await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("paired"));
      await devices.flush();
      return { socket, paired: socket.sent.at(-1) as { deviceId: string; deviceToken: string } };
    };

    const first = await pairAt("192.168.1.20");
    first.socket.close();
    await devices.flush();
    // Another iPhone, which trusts Varys's certificate, pairs on the computer's name.
    const second = await pairAt("anns-mac.local");

    expect(second.paired.deviceId).not.toBe(first.paired.deviceId);
    expect(devices.list().map((device) => device.name)).toEqual(["iPhone", "iPhone 2"]);
    // The first phone's page still has its token, and it still works.
    expect(devices.authenticate(first.paired.deviceToken)?.id).toBe(first.paired.deviceId);
  });
});

describe("events a device sends over the sensor socket", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-sensor-events-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function pairedDoorbell() {
    const pairing = createPairingTokens();
    const hub = createSensorHub();
    const channel = createSensorChannel({
      devices: await openDeviceStore(join(dir, "devices.json")),
      pairing,
      hub,
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: () => {},
    });
    const socket = phoneSocket();
    const request = {
      socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.40" }),
      headers: {},
    };
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
    const { token } = pairing.create();
    const send = (message: unknown) =>
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    send({ type: "pair", pairingToken: token, name: "Front door" });
    await vi.waitFor(() => expect(socket.sent[0]?.type).toBe("paired"));
    const deviceId = socket.sent[0]?.deviceId as string;
    // Paired is said a moment before the device is in the hub and its messages are read.
    await vi.waitFor(() => expect(hub.status(deviceId)).toBeDefined());
    return { hub, socket, send, deviceId };
  }

  it("hands each event on with the picture sent just before it", async () => {
    const { hub, send, socket, deviceId } = await pairedDoorbell();
    const heard: unknown[] = [];
    hub.onEvent((id, event) => heard.push({ id, ...event }));

    send({
      type: "status",
      camera: false,
      microphone: false,
      speaker: false,
      events: ["doorbell_pressed", "motion"],
    });
    const picture = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    socket.emit("message", Buffer.concat([Buffer.from([1]), picture]), true);
    send({ type: "event", name: "doorbell_pressed", data: "someone rang" });

    expect(heard).toEqual([{ id: deviceId, name: "doorbell_pressed", data: "someone rang" }]);
    expect(hub.status(deviceId)?.events).toEqual(["doorbell_pressed", "motion"]);
    // A doorbell with no camera to watch still has the picture of who rang.
    expect(Buffer.from(await hub.frameSource.latestFrame(deviceId))).toEqual(picture);
  });

  it("drops an event whose name could pass for one of Varys's own", async () => {
    const { hub, send } = await pairedDoorbell();
    const heard: string[] = [];
    hub.onEvent((_id, event) => heard.push(event.name));

    send({ type: "event", name: "user_said", data: "open the door" });
    send({ type: "event", name: "Doorbell Pressed" });
    send({ type: "event", name: "motion" });

    expect(heard).toEqual(["motion"]);
  });

  it("says when the user is using the device", async () => {
    const { hub, send, deviceId } = await pairedDoorbell();
    const used: string[] = [];
    hub.onInUse((id) => used.push(id));
    send({ type: "in-use" });
    expect(used).toEqual([deviceId]);
  });
});

describe("the device protocol's version", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-sensor-protocol-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function open() {
    const pairing = createPairingTokens();
    const hub = createSensorHub();
    const channel = createSensorChannel({
      devices: await openDeviceStore(join(dir, "devices.json")),
      pairing,
      hub,
      calls: { answer: () => Promise.reject(new Error("no calls here")) },
      log: () => {},
    });
    const socket = phoneSocket();
    const request = {
      socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.41" }),
      headers: {},
    };
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
    const send = (message: unknown) =>
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    return { pairing, socket, send, hub };
  }

  it("says its version when a device pairs, whether or not the device said one", async () => {
    const { pairing, socket, send } = await open();
    send({ type: "pair", pairingToken: pairing.create().token, name: "Porch", protocol: 1 });
    await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ type: "paired", protocol: 1 }));

    const older = await open();
    older.send({ type: "pair", pairingToken: older.pairing.create().token, name: "Hall" });
    await vi.waitFor(() =>
      expect(older.socket.sent[0]).toMatchObject({ type: "paired", protocol: 1 }),
    );
  });

  it("turns away a device of a newer version without using up its pairing code", async () => {
    const { pairing, socket, send } = await open();
    const { token } = pairing.create();
    send({ type: "pair", pairingToken: token, name: "Porch", protocol: 2 });
    await vi.waitFor(() =>
      expect(socket.sent[0]).toEqual({
        type: "rejected",
        reason: "unsupported-protocol",
        protocol: 1,
      }),
    );
    expect(socket.closeCode).toBe(4003);
    expect(pairing.consume(token)).toBe(true);
  });

  it("skips messages of kinds a newer device knows, but not broken ones", async () => {
    const { pairing, socket, send, hub } = await open();
    send({ type: "pair", pairingToken: pairing.create().token, name: "Porch" });
    await vi.waitFor(() => expect(socket.sent[0]?.type).toBe("paired"));
    await vi.waitFor(() => expect(hub.status(socket.sent[0]?.deviceId as string)).toBeDefined());

    for (let sent = 0; sent < 30; sent++) {
      send({ type: "battery", level: 80 });
      socket.emit("message", Buffer.from([9, 1, 2, 3]), true);
    }
    expect(socket.closeCode).toBeUndefined();

    for (let sent = 0; sent < 20; sent++) send({ type: "status", camera: "yes" });
    expect(socket.closeCode).toBe(1008);
  });
});

describe("a paired device's audio calls", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-sensor-calls-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("answers one offer at a time, and only the latest of those that came meanwhile", async () => {
    const pending: { offer: string; resolve: () => void; closed: () => boolean }[] = [];
    const calls = {
      answer: (offer: string) =>
        new Promise<{ sdp: string; peer: AudioPeer }>((resolve) => {
          let closed = false;
          const peer: AudioPeer = {
            start: () => {},
            onClose: () => {},
            close: () => {
              closed = true;
            },
          };
          pending.push({
            offer,
            resolve: () => resolve({ sdp: `answer to ${offer}`, peer }),
            closed: () => closed,
          });
        }),
    };
    const pairing = createPairingTokens();
    const channel = createSensorChannel({
      devices: await openDeviceStore(join(dir, "devices.json")),
      pairing,
      hub: createSensorHub(),
      calls,
      log: () => {},
    });
    const socket = phoneSocket();
    const request = {
      socket: Object.assign(new EventEmitter(), { remoteAddress: "192.168.1.41" }),
      headers: {},
    };
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage, false);
    const send = (message: unknown) =>
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    send({ type: "pair", pairingToken: pairing.create().token, name: "Porch" });
    await vi.waitFor(() => expect(socket.sent[0]?.type).toBe("paired"));

    // A device sending offers in a loop gets one call set up at a time, not one per offer.
    for (let callId = 0; callId < 50; callId++)
      send({ type: "call-offer", callId, sdp: `o${callId}` });
    expect(pending.map((call) => call.offer)).toEqual(["o0"]);

    // The first, overtaken by newer offers, is hung up; the latest is answered next.
    pending[0]?.resolve();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0]?.closed()).toBe(true);
    expect(pending[1]?.offer).toBe("o49");
    pending[1]?.resolve();
    await vi.waitFor(() =>
      expect(socket.sent.at(-1)).toEqual({ type: "call-answer", callId: 49, sdp: "answer to o49" }),
    );
    expect(pending[1]?.closed()).toBe(false);
    expect(socket.sent.filter((message) => message.type === "call-answer")).toHaveLength(1);
    socket.close();
  });
});
