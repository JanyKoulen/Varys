import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAddedDevices } from "../../src/sensors/device-kinds.js";
import { createSensorHub } from "../../src/sensors/hub.js";
import {
  createEventReader,
  encodeEvent,
  type WyomingEvent,
} from "../../src/sensors/wyoming-protocol.js";
import { satelliteEntry, satelliteKind } from "../../src/sensors/wyoming-satellite.js";
import { audioStreamOf } from "../fakes.js";

describe("the Wyoming protocol", () => {
  it("reads events however their bytes are cut", () => {
    const payload = Buffer.from([1, 0, 2, 0, 3, 0]);
    const bytes = Buffer.concat([
      encodeEvent({ type: "audio-chunk", data: { rate: 16000, width: 2, channels: 1 }, payload }),
      encodeEvent({ type: "ping", data: { text: "hi" } }),
    ]);
    const read = createEventReader();
    const events: WyomingEvent[] = [];
    for (const byte of bytes) events.push(...read(Buffer.from([byte])));
    expect(events).toEqual([
      { type: "audio-chunk", data: { rate: 16000, width: 2, channels: 1 }, payload },
      { type: "ping", data: { text: "hi" } },
    ]);
  });

  it("takes an event's data from after its header, as newer satellites send it", () => {
    const data = Buffer.from(JSON.stringify({ rate: 22050 }));
    const header = Buffer.from(
      `${JSON.stringify({ type: "audio-start", data: { width: 2 }, data_length: data.length })}\n`,
    );
    expect(createEventReader()(Buffer.concat([header, data]))).toEqual([
      { type: "audio-start", data: { width: 2, rate: 22050 } },
    ]);
  });

  it("gives up on a stream that isn't Wyoming or is too big", () => {
    expect(() => createEventReader()(Buffer.from("GET / HTTP/1.1\r\n\r\n"))).toThrow();
    expect(() => createEventReader()(Buffer.alloc(70_000, 0x41))).toThrow(/too long/);
    expect(() =>
      createEventReader()(Buffer.from('{"type":"audio-chunk","payload_length":99999999}\n')),
    ).toThrow();
  });
});

describe("a satellite's entry", () => {
  it("takes an address, with a port when it isn't 10700", () => {
    for (const address of [
      "192.168.1.40",
      "kitchen-pi.local:10700",
      "[fe80::1]:10700",
      "fe80::1",
    ]) {
      expect(satelliteEntry.safeParse({ name: "Kitchen", address }).success).toBe(true);
    }
    for (const address of ["tcp://192.168.1.40", "kitchen pi", "pi:99999", ""]) {
      expect(satelliteEntry.safeParse({ name: "Kitchen", address }).success).toBe(false);
    }
  });
});

/** A satellite as wyoming-satellite runs one: it streams its microphone once asked to. */
function fakeSatellite(options: { refuse?: boolean; garbage?: boolean } = {}) {
  const received: WyomingEvent[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    if (options.refuse === true) {
      socket.destroy();
      return;
    }
    const read = createEventReader();
    let streaming: ReturnType<typeof setInterval> | undefined;
    socket.on("data", (chunk) => {
      for (const event of read(chunk)) {
        received.push(event);
        if (event.type === "run-satellite") {
          if (options.garbage === true) {
            socket.write("this is not json\n");
            continue;
          }
          socket.write(
            encodeEvent({
              type: "run-pipeline",
              data: { start_stage: "wake", snd_format: { rate: 16000, width: 2, channels: 1 } },
            }),
          );
          const payload = Buffer.alloc(640);
          for (let i = 0; i < 320; i++) payload.writeInt16LE(1500, i * 2);
          streaming = setInterval(() => {
            socket.write(
              encodeEvent({
                type: "audio-chunk",
                data: { rate: 16000, width: 2, channels: 1 },
                payload,
              }),
            );
          }, 20);
        }
        if (event.type === "audio-stop") socket.write(encodeEvent({ type: "played", data: {} }));
      }
    });
    socket.on("close", () => {
      clearInterval(streaming);
      sockets.delete(socket);
    });
  });
  return {
    received,
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      return `127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startSatellite(satellite: ReturnType<typeof fakeSatellite>) {
  const address = await satellite.listen();
  const hub = createSensorHub();
  const lines: string[] = [];
  const running = startAddedDevices(
    { satellites: [{ name: "Kitchen", address }] },
    hub,
    { log: (line) => lines.push(line), retryMs: 20 },
    [satelliteKind],
  );
  cleanups.push(
    () => satellite.close(),
    () => running.close(),
  );
  return { hub, lines, id: "satellite-kitchen" };
}

describe("a Wyoming satellite", () => {
  it("is heard once Varys asks it to stream, and speaks", async () => {
    const satellite = fakeSatellite();
    const { hub, lines, id } = await startSatellite(satellite);
    const heard: Int16Array[] = [];
    hub.audioSource.onAudio(id, (samples) => heard.push(samples));
    await vi.waitFor(() =>
      expect(hub.status(id)).toEqual({ camera: false, microphone: true, speaker: true }),
    );
    expect(satellite.received.map((event) => event.type)).toEqual(["describe", "run-satellite"]);
    await vi.waitFor(() => expect(heard.length).toBeGreaterThan(1));
    const last = heard.at(-1) ?? new Int16Array(0);
    expect(Math.abs((last[last.length >> 1] ?? 0) - 1500)).toBeLessThan(20);
    expect(lines).toEqual(["Kitchen: satellite on"]);

    // Half a second at 24 kHz is half a second in the 16 kHz the satellite asked for.
    const line = { sampleRate: 24_000, channels: 1, samples: new Int16Array(12_000).fill(800) };
    await hub.audioSink.play(id, audioStreamOf([line]));
    const spoken = satellite.received.filter((event) => event.type.startsWith("audio-"));
    expect(spoken[0]).toMatchObject({ type: "audio-start", data: { rate: 16000, channels: 1 } });
    expect(spoken.at(-1)?.type).toBe("audio-stop");
    const bytes = spoken.reduce((sum, event) => sum + (event.payload?.length ?? 0), 0);
    expect(Math.abs(bytes - 16_000)).toBeLessThan(16);
  });

  it("says once that it can't be reached while another server has it", async () => {
    const { hub, lines, id } = await startSatellite(fakeSatellite({ refuse: true }));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toBe(
      "Kitchen: can't reach the satellite (it closed the connection; is Home Assistant using it?); trying again",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lines).toHaveLength(1);
    expect(hub.status(id)?.microphone).toBe(false);
  });

  it("drops a connection that sends something that isn't Wyoming", async () => {
    const { lines } = await startSatellite(fakeSatellite({ garbage: true }));
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toContain("it sent something that isn't Wyoming");
  });
});
