import { describe, expect, it } from "vitest";
import { parseMdnsAnswer } from "../../src/sensors/mdns.js";
import { type FoundSatellite, satelliteFrom } from "../../src/sensors/wyoming-discovery.js";
import { type SatelliteNews, satelliteNews } from "../../src/server/satellite-addresses.js";
import type { RunningServer } from "../../src/server/start.js";
import { fakeSatellite } from "../sensors/fake-satellite.js";
import { startTestServer } from "./helpers.js";

function name(text: string): number[] {
  return [...text.split(".").flatMap((label) => [label.length, ...Buffer.from(label)]), 0];
}

function record(owner: number[], type: number, data: number[]): number[] {
  return [...owner, 0, type, 0x80, 1, 0, 0, 0, 120, data.length >> 8, data.length & 0xff, ...data];
}

/** wyoming-satellite's answer: its instance is its MAC address, on port 10700. */
function answer(): Buffer {
  const header = [0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 2];
  const service = name("_wyoming._tcp.local");
  const instance = [12, ...Buffer.from("dca632a1b2c3"), 0xc0, 12];
  const ptr = record(service, 12, instance);
  const pointer = [0xc0, 12 + service.length + 10];
  const host = name("kitchen-pi.local");
  const srv = record(pointer, 33, [0, 0, 0, 0, 0x29, 0xcc, ...host]);
  const a = record(name("kitchen-pi.local"), 1, [192, 168, 1, 41]);
  return Buffer.from([...header, ...ptr, ...srv, ...a]);
}

const kitchen: FoundSatellite = {
  id: "dca632a1b2c3",
  address: "192.168.1.41",
  port: 10700,
  from: "192.168.1.41",
};

describe("following a satellite to its new address", () => {
  it("reads the name a satellite announces, its address and port", () => {
    const [service] = parseMdnsAnswer(answer(), "_wyoming._tcp.local", "192.168.1.41");
    expect(service === undefined ? undefined : satelliteFrom(service)).toEqual(kitchen);
    expect(parseMdnsAnswer(answer(), "_googlecast._tcp.local")).toEqual([]);
  });

  it("learns the name of a satellite where config.json says it is", () => {
    expect(
      satelliteNews([kitchen], [{ name: "Kitchen", address: "192.168.1.41" }], () => true),
    ).toEqual([{ name: "Kitchen", id: "dca632a1b2c3" }]);
    // One given by a name such as kitchen-pi.local is found by it already.
    expect(
      satelliteNews([kitchen], [{ name: "Kitchen", address: "kitchen-pi.local" }], () => true),
    ).toEqual([]);
  });

  it("follows a satellite that stopped working to where its name is now", () => {
    const moved = { ...kitchen, address: "192.168.1.77", from: "192.168.1.77" };
    const kept = { name: "Kitchen", address: "192.168.1.41", id: "dca632a1b2c3" };
    expect(satelliteNews([moved], [kept], () => false)).toEqual([
      {
        name: "Kitchen",
        address: "192.168.1.77",
        moved: { from: "192.168.1.41", to: "192.168.1.77" },
      },
    ]);
    expect(satelliteNews([{ ...moved, port: 10800 }], [kept], () => false)[0]?.address).toBe(
      "192.168.1.77:10800",
    );
    // One that works stays where it is.
    expect(satelliteNews([moved], [kept], () => true)).toEqual([]);
  });

  it("follows a satellite only to the computer that answered for it, on the home network", () => {
    const kept = { name: "Kitchen", address: "192.168.1.41", id: "dca632a1b2c3" };
    // Another computer answering for the satellite can't send Varys to a third one.
    const elsewhere = { ...kitchen, address: "192.168.1.77", from: "192.168.1.66" };
    expect(satelliteNews([elsewhere], [kept], () => false)).toEqual([]);
    expect(satelliteNews([{ ...elsewhere, from: undefined }], [kept], () => false)).toEqual([]);
    // Nor anywhere off the home network.
    const outside = { ...kitchen, address: "203.0.113.5", from: "203.0.113.5" };
    expect(satelliteNews([outside], [kept], () => false)).toEqual([]);
    // Nor can it give the satellite's address a name of its own.
    expect(
      satelliteNews(
        [{ ...kitchen, id: "other", from: "192.168.1.66" }],
        [{ name: "Kitchen", address: "192.168.1.41" }],
        () => true,
      ),
    ).toEqual([]);
  });
});

describe("a satellite the router gave a new address", () => {
  it("is found by the name it announces and heard again, without anyone editing config.json", async () => {
    const satellite = fakeSatellite();
    const [host = "", port = ""] = (await satellite.listen()).split(":");
    // config.json still has an address nothing answers at.
    const entry = { name: "Kitchen", address: `192.0.2.1:${port}`, id: "dca632a1b2c3" };
    let current = { ...entry };
    let running: RunningServer | undefined;
    const kept: SatelliteNews[][] = [];
    const lines: string[] = [];
    const t = await startTestServer({
      addedDevices: { satellites: [entry] },
      findWyomingSatellites: async () => [
        { id: "dca632a1b2c3", address: host, port: Number(port), from: host },
      ],
      cameraCheckMs: 50,
      log: (line) => lines.push(line),
      keepSatellites: async (news) => {
        kept.push([...news]);
        for (const each of news) {
          if (each.address !== undefined) current = { ...current, address: each.address };
        }
        if (running === undefined) throw new Error("not started yet");
        running.setAddedDevices({ satellites: [current] });
      },
    });
    running = t.server;
    try {
      await expect
        .poll(() => t.server.sensorStatus("satellite-kitchen")?.microphone, { timeout: 5000 })
        .toBe(true);
      expect(current.address).toBe(`127.0.0.1:${port}`);
      expect(lines).toContain(
        `Kitchen is at 127.0.0.1:${port} now, not 192.0.2.1:${port}; Varys follows it there`,
      );
    } finally {
      await t.cleanup();
      await satellite.close();
    }
  });
});
