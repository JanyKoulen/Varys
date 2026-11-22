import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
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
