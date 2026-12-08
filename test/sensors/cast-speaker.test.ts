import { afterEach, describe, expect, it, vi } from "vitest";
import { createLineServer, wavOf } from "../../src/sensors/cast-lines.js";
import { castNamespaces } from "../../src/sensors/cast-protocol.js";
import { CastFetchError, createCastSpeaker, hostOf } from "../../src/sensors/cast-speaker.js";
import {
  type CastSpeakerNews,
  castSpeakerDeviceId,
  startCastSpeakers,
} from "../../src/sensors/cast-speakers.js";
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
    await vi.waitFor(() =>
      expect(speaker.seen.at(-1)).toMatchObject({ namespace: castNamespaces.media, type: "STOP" }),
    );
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

  it("says the speaker can't get the line from this computer, not that it is unreachable", async () => {
    const speaker = await fakeSpeaker();
    // A line server nobody can reach, as behind a firewall that turns the speaker away.
    const closed = createLineServer();
    const port = await closed.port();
    closed.close();
    const lines = { ...createLineServer(), port: async () => port };
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => speaker.server.close(),
    );
    const failed = player.play(line());
    await expect(failed).rejects.toBeInstanceOf(CastFetchError);
    await expect(failed).rejects.toThrow("Kitchen couldn't get Varys's voice from this computer");
  });

  it("doesn't count a line that broke off as played", async () => {
    const speaker = await fakeSpeaker({ breaks: true });
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await expect(player.play(line())).rejects.toBeInstanceOf(CastFetchError);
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
    await vi.waitFor(() =>
      expect(speaker.seen.at(-1)).toMatchObject({
        namespace: castNamespaces.receiver,
        type: "STOP",
      }),
    );
  });

  it("keeps a connection the speaker answers pings on", async () => {
    const speaker = await fakeSpeaker();
    const lines = createLineServer();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      heartbeatMs: 50,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.play(line());
    // More pings than a speaker that doesn't answer gets before it is given up on.
    await vi.waitFor(() => expect(speaker.pings()).toBeGreaterThanOrEqual(5));
    await player.play(line());
    expect(speaker.launches()).toBe(1);
  });

  it("gives up on a speaker that stops answering, so the next line connects again", async () => {
    const speaker = await fakeSpeaker();
    const lines = createLineServer();
    const log = vi.fn();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      log,
      heartbeatMs: 50,
      connectMs: 2000,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.play(line());
    speaker.hang();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("Kitchen: stopped answering"));
    const started = Date.now();
    await player.play(line());
    expect(Date.now() - started).toBeLessThan(1000);
    expect(speaker.launches()).toBe(2);
  });
  it("closes a watching connection the speaker never answered, before it watches again", async () => {
    const speaker = await fakeSpeaker({ tellsStatus: false });
    const lines = createLineServer();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      connectMs: 50,
      rewatchMs: 20,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    player.watch(() => {});
    let most = 0;
    for (let tick = 0; tick < 10; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      most = Math.max(most, speaker.connections());
    }
    expect(most).toBe(1);
  });

  it("starts one player for two lines at once, and closes it once they are done", async () => {
    const speaker = await fakeSpeaker();
    const lines = createLineServer();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      keepOpenMs: 20,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await Promise.all([player.play(line()), player.play(line())]);
    expect(speaker.launches()).toBe(1);
    expect(speaker.fetched).toHaveLength(2);
    await vi.waitFor(() => expect(speaker.connections()).toBe(0));
  });

  it("closes a connection whose player never started, rather than keep one for each line", async () => {
    const speaker = await fakeSpeaker({ startsPlayer: false });
    const lines = createLineServer();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      connectMs: 50,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    for (let tries = 0; tries < 3; tries++) {
      await expect(player.play(line())).rejects.toThrow("didn't answer in time");
    }
    await vi.waitFor(() => expect(speaker.connections()).toBe(0));
    expect(speaker.launches()).toBe(3);
  });
});

describe("cast speakers from config.json", () => {
  it("turns music on the speaker down while the user may talk to Varys, and back up", async () => {
    const speaker = await fakeSpeaker({ playing: "music-app" });
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.quieter(true);
    expect(speaker.volume.level).toBe(0.2);
    // Asked again while down, it stays where it is.
    await player.quieter(true);
    expect(speaker.volume.level).toBe(0.2);
    await player.quieter(false);
    expect(speaker.volume.level).toBe(0.8);
  });

  it("leaves a speaker that plays nothing as it is", async () => {
    const speaker = await fakeSpeaker();
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.quieter(true);
    await player.quieter(false);
    expect(speaker.volume.level).toBe(0.8);
    expect(speaker.seen.some((each) => each.type === "SET_VOLUME")).toBe(false);
  });

  it("keeps a volume the user set while it was down", async () => {
    const speaker = await fakeSpeaker({ playing: "music-app" });
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.quieter(true);
    speaker.volume.level = 0.5;
    await player.quieter(false);
    expect(speaker.volume.level).toBe(0.5);
  });

  it("plays Varys's own line at the speaker's volume", async () => {
    const speaker = await fakeSpeaker({ playing: "music-app" });
    const lines = createLineServer();
    const player = createCastSpeaker({ name: "Kitchen", where: speaker.where, lines });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.quieter(true);
    await player.play(line());
    expect(speaker.volume.level).toBe(0.8);
    expect(speaker.fetched).toHaveLength(1);
  });

  it("goes back up by itself if nothing turns it up", async () => {
    const speaker = await fakeSpeaker({ playing: "music-app" });
    const lines = createLineServer();
    const player = createCastSpeaker({
      name: "Kitchen",
      where: speaker.where,
      lines,
      maxQuieterMs: 50,
    });
    cleanup.push(
      () => player.close(),
      () => lines.close(),
      () => speaker.server.close(),
    );
    await player.quieter(true);
    expect(speaker.volume.level).toBe(0.2);
    await vi.waitFor(() => expect(speaker.volume.level).toBe(0.8));
  });

  it("names a speaker's device after its Cast id, else its name", () => {
    expect(castSpeakerDeviceId({ name: "Living Room speaker" })).toBe("cast-living-room-speaker");
    expect(castSpeakerDeviceId({ name: "Wohnzimmer Lautsprecher Küche" })).toBe(
      "cast-wohnzimmer-lautsprecher-kuche",
    );
    expect(castSpeakerDeviceId({ name: "Living Room speaker", id: "0f1e2d" })).toBe("cast-0f1e2d");
  });

  it("learns a speaker's Cast id when found by name, and keeps it when it is renamed", async () => {
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    const news: CastSpeakerNews[] = [];
    let name = "TV speaker";
    let searches = 0;
    const speakers = startCastSpeakers([{ name: "TV speaker" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach: () => attached.delete(id) };
      },
      find: async () => {
        searches += 1;
        return [{ name, address: "127.0.0.1", port: 9, id: "0f1e2d" }];
      },
      learned: (each) => news.push(each),
      log: (line) => logged.push(line),
      searchMs: 10,
    });
    cleanup.push(() => speakers.close());
    await vi.waitFor(() => expect([...attached.keys()]).toEqual(["cast-0f1e2d"]));
    expect(news).toEqual([
      {
        id: "0f1e2d",
        name: "TV speaker",
        deviceId: "cast-0f1e2d",
        listed: true,
        before: { name: "TV speaker", deviceId: "cast-tv-speaker" },
      },
    ]);
    // Renamed in the Google Home app: the same device, under its new name.
    name = "Den speaker";
    await vi.waitFor(() => expect(speakers.list()[0]?.name).toBe("Den speaker"));
    expect(speakers.list()).toEqual([
      { id: "cast-0f1e2d", name: "Den speaker", listed: true, namedByDevice: true },
    ]);
    expect(logged).toContain("TV speaker is called Den speaker now");
    expect(news.at(-1)).toEqual({
      id: "0f1e2d",
      name: "Den speaker",
      deviceId: "cast-0f1e2d",
      listed: true,
      before: { name: "TV speaker", deviceId: "cast-0f1e2d" },
    });
    const told = news.length;
    const seen = searches;
    await vi.waitFor(() => expect(searches).toBeGreaterThan(seen + 2));
    expect(news).toHaveLength(told);
    expect([...attached.keys()]).toEqual(["cast-0f1e2d"]);
  });

  it("names the speakers found instead of one it can't find by name", async () => {
    const logged: string[] = [];
    const speakers = startCastSpeakers([{ name: "TV speaker" }], {
      attach: () => ({ detach() {} }),
      find: async () => [{ name: "Hall Mini", address: "127.0.0.1", port: 9, id: "0f1e2d" }],
      log: (line) => logged.push(line),
      everyFound: true,
    });
    cleanup.push(() => speakers.close());
    await vi.waitFor(() =>
      expect(logged).toContain(
        "can't find the Cast speaker called TV speaker on the network yet; Varys keeps looking (found Hall Mini: if it was renamed, pick it with varys use speaker)",
      ),
    );
  });

  it("finds a speaker config.json knows the Cast id of, whatever it is called now", async () => {
    const attached: string[] = [];
    const logged: string[] = [];
    const speakers = startCastSpeakers([{ name: "TV speaker", id: "0f1e2d" }], {
      attach: (id) => {
        attached.push(id);
        return { detach() {} };
      },
      find: async () => [
        { name: "TV speaker 2", address: "127.0.0.1", port: 9, id: "aaaa" },
        { name: "Kitchen", address: "127.0.0.1", port: 9, id: "0f1e2d" },
      ],
      log: (line) => logged.push(line),
    });
    cleanup.push(() => speakers.close());
    await vi.waitFor(() => expect(attached).toEqual(["cast-0f1e2d"]));
    expect(speakers.listed()).toEqual([
      { id: "cast-0f1e2d", name: "Kitchen", listed: true, namedByDevice: true },
    ]);
    expect(logged).toContain("TV speaker is called Kitchen now");
  });

  it("makes a speaker a device once it is found by name, and keeps looking for the rest", async () => {
    const speaker = await fakeSpeaker();
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    let searches = 0;
    const where = await speaker.where();
    const speakers = startCastSpeakers([{ name: "living room speaker" }, { name: "Kitchen" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach: () => attached.delete(id) };
      },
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

  it("stops being a device while it can't be reached, and comes back when found", async () => {
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    let home = true;
    const speakers = startCastSpeakers([{ name: "Living room speaker" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach: () => attached.delete(id) };
      },
      // On another network the speaker's old address answers nothing.
      find: async () =>
        home ? [{ name: "Living room speaker", address: "127.0.0.1", port: 9 }] : [],
      log: (line) => logged.push(line),
      searchMs: 20,
    });
    cleanup.push(() => speakers.close());
    while (!attached.has("cast-living-room-speaker"))
      await new Promise((resolve) => setTimeout(resolve, 5));
    home = false;
    await expect(attached.get("cast-living-room-speaker")?.play(line())).rejects.toThrow(
      "Living room speaker can't be reached on this network",
    );
    expect(attached.has("cast-living-room-speaker")).toBe(false);
    expect(logged).toContain(
      "Living room speaker can't be reached; Varys speaks elsewhere until it's back",
    );
    home = true;
    while (!attached.has("cast-living-room-speaker"))
      await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it("follows a speaker to the new address the network gives it", async () => {
    const before = await fakeSpeaker();
    const after = await fakeSpeaker();
    let where = await before.where();
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    const speakers = startCastSpeakers([{ name: "Kitchen speaker" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach: () => attached.delete(id) };
      },
      find: async () => [{ name: "Kitchen speaker", ...where }],
      log: (line) => logged.push(line),
      searchMs: 20,
    });
    cleanup.push(
      () => speakers.close(),
      () => before.server.close(),
      () => after.server.close(),
    );
    while (!attached.has("cast-kitchen-speaker")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await attached.get("cast-kitchen-speaker")?.play(line());
    where = await after.where();
    while (!logged.includes("Kitchen speaker is at a new address on the network now")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The connection to the old address is closed, so the next line goes to the new one.
    await attached.get("cast-kitchen-speaker")?.play(line());
    expect(before.fetched).toHaveLength(1);
    expect(after.fetched).toHaveLength(1);
  });

  it("says once what to do when the speaker answers but can't get Varys's voice", async () => {
    const speaker = await fakeSpeaker({ breaks: true });
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    const { address, port } = await speaker.where();
    const speakers = startCastSpeakers([{ name: "Living room speaker" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach: () => attached.delete(id) };
      },
      find: async () => [{ name: "Living room speaker", address, port }],
      log: (text) => logged.push(text),
      searchMs: 20,
      advice: "let it through the firewall",
    });
    cleanup.push(
      () => speakers.close(),
      () => speaker.server.close(),
    );
    for (let time = 0; time < 2; time++) {
      while (!attached.has("cast-living-room-speaker")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await expect(attached.get("cast-living-room-speaker")?.play(line())).rejects.toThrow(
        CastFetchError,
      );
    }
    expect(logged.filter((text) => text.startsWith("Living room speaker answers"))).toEqual([
      "Living room speaker answers, but can't get Varys's voice from this computer (let it through the firewall); Varys speaks elsewhere until it can",
      "Living room speaker answers, but can't get Varys's voice from this computer; Varys speaks elsewhere until it can",
    ]);
    expect(logged.join("\n")).not.toContain("can't be reached");
  });

  it("says while another app plays there, and once it stops", async () => {
    const speaker = await fakeSpeaker({ playing: "music-app" });
    const where = await speaker.where();
    const busy: boolean[] = [];
    const logged: string[] = [];
    const speakers = startCastSpeakers([{ name: "Living room speaker" }], {
      attach: () => ({ detach() {}, busy: (on) => busy.push(on) }),
      find: async () => [{ name: "Living room speaker", ...where }],
      log: (line) => logged.push(line),
      searchMs: 1000,
    });
    cleanup.push(
      () => speakers.close(),
      () => speaker.server.close(),
    );
    await vi.waitFor(() => expect(busy).toEqual([true]));
    speaker.play(undefined);
    await vi.waitFor(() => expect(busy).toEqual([true, false]));
    expect(logged).toContain(
      "Living room speaker is playing something else; Varys speaks elsewhere so it isn't cut off",
    );
    expect(logged).toContain("Living room speaker is free again");
  });

  it("doesn't take its own line for another app", async () => {
    const speaker = await fakeSpeaker();
    const where = await speaker.where();
    const busy: boolean[] = [];
    const attached = new Map<string, SpeechPlayer>();
    const speakers = startCastSpeakers([{ name: "Living room speaker" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach() {}, busy: (on) => busy.push(on) };
      },
      find: async () => [{ name: "Living room speaker", ...where }],
      log: () => {},
      searchMs: 1000,
    });
    cleanup.push(
      () => speakers.close(),
      () => speaker.server.close(),
    );
    await vi.waitFor(() => expect(attached.has("cast-living-room-speaker")).toBe(true));
    await attached.get("cast-living-room-speaker")?.play(line());
    expect(speaker.fetched).toHaveLength(1);
    expect(busy).toEqual([]);
  });

  it("with everyFound, makes each other speaker on the network a device too", async () => {
    const attached = new Map<string, SpeechPlayer>();
    const logged: string[] = [];
    let searches = 0;
    const speakers = startCastSpeakers([{ name: "Living room speaker" }], {
      attach: (id, player) => {
        attached.set(id, player);
        return { detach: () => attached.delete(id) };
      },
      find: async () => {
        searches += 1;
        return [
          { name: "Living room speaker", address: "127.0.0.1", port: 9 },
          { name: "Kitchen speaker", address: "127.0.0.1", port: 9 },
        ];
      },
      log: (line) => logged.push(line),
      searchMs: 20,
      everyFound: true,
    });
    cleanup.push(() => speakers.close());
    while (searches < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    expect([...attached.keys()]).toEqual(["cast-living-room-speaker", "cast-kitchen-speaker"]);
    expect(speakers.list()).toEqual([
      {
        id: "cast-living-room-speaker",
        name: "Living room speaker",
        listed: true,
        namedByDevice: false,
      },
      { id: "cast-kitchen-speaker", name: "Kitchen speaker", listed: false, namedByDevice: false },
    ]);
    expect(logged.filter((line) => line.startsWith("found the Cast speaker"))).toEqual([
      "found the Cast speaker Kitchen speaker; Varys speaks there once it's picked",
    ]);
  });

  it("looks for speakers on the network with none in config.json only with everyFound", async () => {
    let searches = 0;
    const speakers = startCastSpeakers([], {
      attach: () => ({ detach() {} }),
      find: async () => {
        searches += 1;
        return [];
      },
      log: () => {},
      searchMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    speakers.close();
    expect(searches).toBe(0);
    expect(speakers.list()).toEqual([]);
  });

  it("uses the address config.json gives once something answers there", async () => {
    const attached: string[] = [];
    const asked: string[] = [];
    const speakers = startCastSpeakers([{ name: "Den", address: "192.168.1.30" }], {
      attach: (id) => {
        attached.push(id);
        return { detach() {} };
      },
      find: async () => {
        throw new Error("never asked");
      },
      reachable: async (address, port) => {
        asked.push(`${address}:${port}`);
        return true;
      },
      log: () => {},
    });
    cleanup.push(() => speakers.close());
    while (attached.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(attached).toEqual(["cast-den"]);
    expect(asked).toEqual(["192.168.1.30:8009"]);
  });
  it("follows a speaker config.json gives by address to its new one, by its Cast id", async () => {
    const attached: string[] = [];
    const learned: CastSpeakerNews[] = [];
    const logged: string[] = [];
    // The router gave the Den speaker another address; nothing answers at the old one.
    const speakers = startCastSpeakers([{ name: "Den", address: "192.168.1.30", id: "abc" }], {
      attach: (id) => {
        attached.push(id);
        return { detach() {} };
      },
      find: async () => [
        { name: "Den", address: "192.168.1.31", port: 8009, id: "abc", from: "192.168.1.31" },
      ],
      reachable: async (address) => address === "192.168.1.31",
      learned: (news) => learned.push(news),
      log: (line) => logged.push(line),
      everyFound: true,
    });
    cleanup.push(() => speakers.close());
    while (attached.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(attached).toEqual(["cast-abc"]);
    expect(logged).toContain(
      "Den is at 192.168.1.31 now, not 192.168.1.30; Varys follows it there",
    );
    expect(learned).toEqual([
      {
        id: "abc",
        name: "Den",
        deviceId: "cast-abc",
        listed: true,
        address: "192.168.1.31",
        before: { name: "Den", deviceId: "cast-abc", address: "192.168.1.30" },
      },
    ]);
  });

  it("follows a speaker only to the computer that answered for it", async () => {
    const asked: string[] = [];
    const logged: string[] = [];
    let searched = 0;
    // Another computer answers for the Den speaker's Cast id, with a third one's address.
    const speakers = startCastSpeakers([{ name: "Den", address: "192.168.1.30", id: "abc" }], {
      attach: () => ({ detach() {} }),
      find: async () => {
        searched += 1;
        return [
          { name: "Den", address: "192.168.1.31", port: 8009, id: "abc", from: "192.168.1.66" },
        ];
      },
      reachable: async (address) => {
        asked.push(address);
        return false;
      },
      log: (line) => logged.push(line),
      everyFound: true,
    });
    cleanup.push(() => speakers.close());
    while (asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(searched).toBeGreaterThan(0);
    expect(asked).toEqual(["192.168.1.30"]);
    expect(logged.filter((line) => line.includes("Varys follows it there"))).toEqual([]);
  });

  it("learns the Cast id of a speaker config.json gives by address, where it answers", async () => {
    const learned: CastSpeakerNews[] = [];
    const speakers = startCastSpeakers([{ name: "Den", address: "192.168.1.30" }], {
      attach: () => ({ detach() {} }),
      find: async () => [{ name: "Den", address: "192.168.1.30", port: 8009, id: "abc" }],
      reachable: async () => true,
      learned: (news) => learned.push(news),
      log: () => {},
      everyFound: true,
    });
    cleanup.push(() => speakers.close());
    while (learned.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(learned[0]).toMatchObject({ id: "abc", address: "192.168.1.30", listed: true });
  });
});
