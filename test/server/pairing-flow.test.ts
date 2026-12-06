import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import {
  closed,
  messageQueue,
  ofType,
  openSocket,
  startTestServer,
  type TestServer,
} from "./helpers.js";

interface DevicesMessage {
  devices: Array<{ id: string; name: string; connected: boolean }>;
}

describe("phone pairing", () => {
  let t: TestServer;
  let consoleSocket: WebSocket;
  let consoleMessages: ReturnType<typeof messageQueue>;

  const openSensor = () =>
    openSocket(`wss://localhost:${t.server.port}/ws/sensor`, { ca: t.ca, origin: t.origin });

  const createPairingToken = async () => {
    consoleSocket.send(JSON.stringify({ type: "create-pairing" }));
    const pairing = await consoleMessages.next<{ links: string[]; expiresAt: number }>(
      ofType("pairing"),
    );
    expect(pairing.links).toHaveLength(1);
    const link = new URL(pairing.links[0] ?? "");
    expect(link.origin).toBe(`https://192.168.1.50:${t.server.port}`);
    expect(link.pathname).toBe("/sensor/");
    expect(pairing.expiresAt - Date.now()).toBeGreaterThan(9 * 60 * 1000);
    return link.hash.replace("#pair=", "");
  };

  const latestDevices = async (predicate: (message: DevicesMessage) => boolean) => {
    for (;;) {
      const message = await consoleMessages.next<DevicesMessage>(ofType("devices"));
      if (predicate(message)) return message.devices;
    }
  };

  beforeAll(async () => {
    t = await startTestServer({ addresses: ["192.168.1.50"] });
    consoleSocket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    consoleMessages = messageQueue(consoleSocket);
    expect((await consoleMessages.next<DevicesMessage>(ofType("devices"))).devices).toEqual([]);
  });
  afterAll(async () => {
    consoleSocket.close();
    await t.cleanup();
  });

  it("pairs a phone, reconnects it with its device token, and revokes it", async () => {
    const pairingToken = await createPairingToken();

    const phone = await openSensor();
    const phoneMessages = messageQueue(phone);
    phone.send(JSON.stringify({ type: "pair", pairingToken, name: "Kitchen phone" }));
    const paired = await phoneMessages.next<{ deviceId: string; deviceToken: string }>(
      ofType("paired"),
    );
    expect(paired.deviceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const [listed] = await latestDevices((m) => m.devices.some((d) => d.connected));
    expect(listed).toMatchObject({ id: paired.deviceId, name: "Kitchen phone", connected: true });

    const stored = await readFile(join(t.home, "devices.json"), "utf8");
    expect(stored).not.toContain(paired.deviceToken);
    expect(stored).not.toContain(pairingToken);

    phone.close();
    await latestDevices((m) => m.devices.every((d) => !d.connected));

    const again = await openSensor();
    const againMessages = messageQueue(again);
    again.send(JSON.stringify({ type: "hello", deviceToken: paired.deviceToken }));
    // The phone hears every way to reach this computer, to try another when one stops working.
    expect(await againMessages.next(ofType("welcome"))).toEqual({
      type: "welcome",
      deviceId: paired.deviceId,
      name: "Kitchen phone",
      origins: [`https://192.168.1.50:${t.server.port}`],
      protocol: 1,
    });
    await latestDevices((m) => m.devices.some((d) => d.connected));

    const revokedClose = closed(again);
    consoleSocket.send(JSON.stringify({ type: "revoke", deviceId: paired.deviceId }));
    expect(await againMessages.next(ofType("revoked"))).toEqual({ type: "revoked" });
    expect((await revokedClose).code).toBe(4001);
    await latestDevices((m) => m.devices.length === 0);

    const afterRevoke = await openSensor();
    const afterMessages = messageQueue(afterRevoke);
    const rejectedClose = closed(afterRevoke);
    afterRevoke.send(JSON.stringify({ type: "hello", deviceToken: paired.deviceToken }));
    expect(await afterMessages.next(ofType("rejected"))).toEqual({
      type: "rejected",
      reason: "unknown-device",
    });
    expect((await rejectedClose).code).toBe(4003);
  });

  it("does not accept a pairing code twice", async () => {
    const pairingToken = await createPairingToken();
    const first = await openSensor();
    const firstMessages = messageQueue(first);
    first.send(JSON.stringify({ type: "pair", pairingToken, name: "First" }));
    await firstMessages.next(ofType("paired"));

    const second = await openSensor();
    const secondMessages = messageQueue(second);
    second.send(JSON.stringify({ type: "pair", pairingToken, name: "Second" }));
    expect(await secondMessages.next(ofType("rejected"))).toEqual({
      type: "rejected",
      reason: "invalid-pairing-code",
    });
    first.close();
  });

  it("closes sensors whose first message is not a valid pair or hello", async () => {
    const sensor = await openSensor();
    const done = closed(sensor);
    sensor.send(JSON.stringify({ type: "hello", deviceToken: "guess" }));
    expect((await done).code).toBe(4003);
  });

  it("cuts off a socket that sends a large message before pairing", async () => {
    const stranger = await openSensor();
    const done = closed(stranger);
    stranger.send(Buffer.alloc(1_000_000), { binary: true });
    // Dropped on the spot, without the "expected pair or hello" Varys sends once it read one.
    expect((await done).code).toBe(1006);

    const pairingToken = await createPairingToken();
    const phone = await openSensor();
    const phoneMessages = messageQueue(phone);
    phone.send(JSON.stringify({ type: "pair", pairingToken, name: "Hall phone" }));
    await phoneMessages.next(ofType("paired"));
    phone.close();
  });

  it("replaces an older connection from the same device", async () => {
    const pairingToken = await createPairingToken();
    const first = await openSensor();
    const firstMessages = messageQueue(first);
    first.send(JSON.stringify({ type: "pair", pairingToken, name: "Two tabs" }));
    const { deviceToken } = await firstMessages.next<{ deviceToken: string }>(ofType("paired"));

    const firstClosed = closed(first);
    const second = await openSensor();
    const secondMessages = messageQueue(second);
    second.send(JSON.stringify({ type: "hello", deviceToken }));
    await secondMessages.next(ofType("welcome"));
    expect((await firstClosed).code).toBe(4002);
    second.close();
  });

  it("refuses sensor sockets opened from another site", async () => {
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/sensor`, {
        ca: t.ca,
        origin: "https://evil.example",
      }),
    ).rejects.toThrow("403");
  });

  it("lets a device that isn't a browser connect without an Origin, but not to the console", async () => {
    const board = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, { ca: t.ca });
    board.close();
    await expect(
      openSocket(`wss://localhost:${t.server.port}/ws/console`, { ca: t.ca }),
    ).rejects.toThrow("403");
  });
});
