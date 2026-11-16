import { afterEach, describe, expect, it } from "vitest";
import { castNamespaces } from "../../src/sensors/cast-protocol.js";
import {
  castSpeakerDeviceId,
  createCastSpeaker,
  createLineServer,
  hostOf,
  startCastSpeakers,
  wavOf,
} from "../../src/sensors/cast-speaker.js";
import type { SpeechPlayer } from "../../src/sensors/hub.js";
import { audioStreamOf } from "../fakes.js";
import { fakeSpeaker, fetch } from "./fake-cast-speaker.js";

const line = () =>
  audioStreamOf([
    { sampleRate: 24_000, channels: 1, samples: new Int16Array(240).fill(100) },
    { sampleRate: 24_000, channels: 1, samples: new Int16Array(240).fill(200) },
  ]);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const each of cleanup.splice(0)) each();
});

describe("cast speaker", () => {
  it("writes a line as a WAV file", async () => {
    const wav = await wavOf(line());
    expect(wav?.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav?.readUInt32LE(24)).toBe(24_000);
    expect(wav?.length).toBe(44 + 480 * 2);
    expect(await wavOf(audioStreamOf([]))).toBeUndefined();
  });

  it("puts IPv6 addresses in brackets", () => {
    expect(hostOf("::ffff:192.168.1.5")).toBe("192.168.1.5");
    expect(hostOf("fe80::1")).toBe("[fe80::1]");
  });

  it("plays a line on the speaker and resolves once it has played", async () => {
    const speaker = await fakeSpeaker();
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.play(line());
    expect(speaker.fetched).toHaveLength(1);
    expect(speaker.fetched[0]?.status).toBe(200);
    expect(speaker.fetched[0]?.body.length).toBe(44 + 480 * 2);
    expect(speaker.seen.map((each) => each.type)).toEqual(["CONNECT", "LAUNCH", "CONNECT", "LOAD"]);
    expect(speaker.seen[2]?.to).toBe("web-1");
    // The next line goes to the player already open: no second launch, so no second chime.
    await player.play(line());
    expect(speaker.launches()).toBe(1);
    expect(speaker.fetched).toHaveLength(2);
  });

  it("serves a line only while it plays", async () => {
    const lines = createLineServer();
    cleanup.push(() => lines.close());
    const port = await lines.port();
    const path = lines.offer(Buffer.from("RIFF"));
    expect((await fetch(`http://127.0.0.1:${port}${path}`)).status).toBe(200);
    lines.drop(path);
    expect((await fetch(`http://127.0.0.1:${port}${path}`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/cast/guess.wav`)).status).toBe(404);
  });

  it("stops the line on the speaker when Varys stops talking", async () => {
    const speaker = await fakeSpeaker({ finishes: false });
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    const stop = new AbortController();
    const playing = player.play(line(), stop.signal);
    while (speaker.fetched.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    await playing;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(speaker.seen.at(-1)).toMatchObject({ namespace: castNamespaces.media, type: "STOP" });
  });

  it("fails plainly when the speaker can't be found", async () => {
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: async () => undefined, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
    );
    await expect(player.play(line())).rejects.toThrow("Kitchen isn't on the network");
  });

  it("closes the player after a quiet minute, freeing the speaker", async () => {
    const speaker = await fakeSpeaker();
    const lines = createLineServer();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      keepOpenMs: 10,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.play(line());
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(speaker.seen.at(-1)).toMatchObject({ namespace: castNamespaces.receiver, type: "STOP" });
  });
});

describe("cast speakers from config.json", () => {
  it("names a speaker's device after it", () => {
    expect(castSpeakerDeviceId("Living Room speaker")).toBe("cast-living-room-speaker");
  });

  it("makes a speaker a device once it is found by name, and keeps looking for the rest", async () => {
    const speaker = await fakeSpeaker();
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    let searches = 0;
    const where = await speaker.where();
    const speakers = startCastSpeakers([{ name: "living room speaker" }, { name: "Kitchen" }], {
      attach: (id, player) => attached.set(id, player),
      find: async () => {
        searches += 1;
        return [{ name: "Living Room speaker", ...where }];
      },
      log: (line) => logged.push(line),
      searchMs: 20,
    });
    cleanup.push(
      () => speakers.close(),
      () => speaker.server.close(),
    );
    while (searches < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    expect([...attached.keys()]).toEqual(["cast-living-room-speaker"]);
    expect(logged).toContain(
      "can't find the Cast speaker called Kitchen on the network yet; Varys keeps looking",
    );
    await attached.get("cast-living-room-speaker")?.play(line());
    expect(speaker.fetched).toHaveLength(1);
  });

  it("uses the address config.json gives without looking", () => {
    const attached: string[] = [];
    const speakers = startCastSpeakers([{ name: "Den", address: "192.168.1.30" }], {
      attach: (id) => attached.push(id),
      find: async () => {
        throw new Error("never asked");
      },
      log: () => {},
    });
    cleanup.push(() => speakers.close());
    expect(attached).toEqual(["cast-den"]);
  });
});
