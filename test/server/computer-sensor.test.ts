import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { consoleProtocols } from "../../src/console/protocol.js";
import { encodeFrame } from "../../src/sensors/binary.js";
import { lanAddresses } from "../../src/server/network.js";
import { fakeJpeg } from "../sensors/fixtures.js";
import {
  closed,
  messageQueue,
  ofType,
  openSocket,
  startTestServer,
  type TestServer,
} from "./helpers.js";

describe("computer sensor", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("lets the console on this computer stream without pairing", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    const messages = messageQueue(socket);
    socket.send(JSON.stringify({ type: "hello-local" }));
    expect(await messages.next(ofType("welcome"))).toEqual({
      type: "welcome",
      deviceId: "computer",
      name: "This computer",
      protocol: 1,
    });

    const jpeg = fakeJpeg(32);
    socket.send(encodeFrame(jpeg));
    await expect
      .poll(() => t.server.frames.latestFrame("computer").then((frame) => frame.length))
      .toBe(32);

    socket.close();
    await expect(readFile(join(t.home, "devices.json"), "utf8")).rejects.toThrow();
  });

  it("refuses hello-local for other host names", async () => {
    const host = `evil.example:${t.server.port}`;
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, {
      ca: t.ca,
      origin: `https://${host}`,
      protocols: t.protocols,
      headers: { Host: host },
    });
    const messages = messageQueue(socket);
    const done = closed(socket);
    socket.send(JSON.stringify({ type: "hello-local" }));
    expect(await messages.next(ofType("rejected"))).toEqual({
      type: "rejected",
      reason: "not-local",
    });
    expect((await done).code).toBe(4003);
  });

  it("refuses hello-local from this computer without the console's key", async () => {
    for (const protocols of [[], ["varys"], consoleProtocols("guessedguessedguessed00")]) {
      const socket = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, {
        ca: t.ca,
        origin: t.origin,
        protocols,
      });
      const messages = messageQueue(socket);
      socket.send(JSON.stringify({ type: "hello-local" }));
      expect(await messages.next(ofType("rejected"))).toEqual({
        type: "rejected",
        reason: "not-local",
      });
    }
  });

  it("refuses hello-local that a proxy on this computer passed on", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/sensor`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
      headers: { "X-Forwarded-For": "203.0.113.7" },
    });
    const messages = messageQueue(socket);
    socket.send(JSON.stringify({ type: "hello-local" }));
    expect(await messages.next(ofType("rejected"))).toEqual({
      type: "rejected",
      reason: "not-local",
    });
  });
});

const [lanAddress] = lanAddresses();

describe.skipIf(lanAddress === undefined)("computer sensor over the network", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer({ host: undefined, addresses: lanAddress ? [lanAddress] : [] });
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("refuses hello-local from another machine, even claiming to be localhost", async () => {
    const host = `localhost:${t.server.port}`;
    const socket = await openSocket(`wss://${lanAddress}:${t.server.port}/ws/sensor`, {
      origin: `https://${host}`,
      headers: { Host: host },
    });
    const messages = messageQueue(socket);
    socket.send(JSON.stringify({ type: "hello-local" }));
    expect(await messages.next(ofType("rejected"))).toMatchObject({ reason: "not-local" });
  });
});
