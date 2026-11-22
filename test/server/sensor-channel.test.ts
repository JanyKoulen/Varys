import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { createSensorHub } from "../../src/sensors/hub.js";
import { CLOSE_TIMED_OUT } from "../../src/sensors/protocol.js";
import { openDeviceStore } from "../../src/server/devices.js";
import { createPairingTokens } from "../../src/server/pairing.js";
import { createSensorChannel } from "../../src/server/sensor-channel.js";

/** Just enough of a phone's socket: it takes messages and can hang up. */
function phoneSocket() {
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    closeCode: undefined as number | undefined,
    send: () => {},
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
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage);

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
    channel.accept(socket as unknown as WebSocket, request as IncomingMessage);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The phone's page gives up for good on a rejection, and tries again on this one.
    expect(socket.closeCode).toBe(CLOSE_TIMED_OUT);
  });
});
