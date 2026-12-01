import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CastSpeakerNews } from "../../src/sensors/cast-speakers.js";
import { audioStreamOf } from "../fakes.js";
import { fakeSpeaker } from "../sensors/fake-cast-speaker.js";
import { startTestServer, type TestServer } from "./helpers.js";

/** A Google Home that Varys speaks through. */
describe("a Cast speaker", () => {
  let t: TestServer;
  let speaker: Awaited<ReturnType<typeof fakeSpeaker>>;

  beforeAll(async () => {
    speaker = await fakeSpeaker();
    const where = await speaker.where();
    t = await startTestServer({
      castSpeakers: [{ name: "Living Room speaker" }],
      findCastDevices: async () => [{ name: "Living Room speaker", ...where }],
    });
  });
  afterAll(async () => {
    await t.cleanup();
    speaker.server.close();
  });

  it("is a device with only a speaker, and the place's speaker", async () => {
    expect(t.server.castSpeakers()).toEqual([
      { id: "cast-living-room-speaker", name: "Living Room speaker" },
    ]);
    await expect
      .poll(() => t.server.places.device("home", "speaker")?.name)
      .toBe("Living Room speaker");
    expect(t.server.sensorStatus("cast-living-room-speaker")).toEqual({
      camera: false,
      microphone: false,
    });
    expect(t.server.places.device("home", "microphone")).toBeUndefined();
  });

  it("says what Varys says there", async () => {
    await t.server.speakers.play(
      "home",
      audioStreamOf([{ sampleRate: 24_000, channels: 1, samples: new Int16Array(480) }]),
    );
    expect(speaker.fetched).toHaveLength(1);
    expect(speaker.fetched[0]?.status).toBe(200);
  });
});

/** A Google Home on the network that config.json doesn't list. */
describe("a Cast speaker only found on the network", () => {
  let t: TestServer;
  let speaker: Awaited<ReturnType<typeof fakeSpeaker>>;

  beforeAll(async () => {
    speaker = await fakeSpeaker();
    const where = await speaker.where();
    t = await startTestServer({
      findCastDevices: async () => [
        { name: "Kitchen speaker", model: "Google Home Mini", ...where },
      ],
    });
  });
  afterAll(async () => {
    await t.cleanup();
    speaker.server.close();
  });

  it("is offered as a speaker, but Varys doesn't speak there by itself", async () => {
    await expect
      .poll(() => t.server.places.list()[0]?.options.speaker.map((device) => device.name))
      .toEqual(["Kitchen speaker"]);
    expect(t.server.castSpeakers()).toEqual([
      {
        id: "cast-kitchen-speaker",
        name: "Kitchen speaker",
        found: true,
        model: "Google Home Mini",
      },
    ]);
    expect(t.server.places.list()[0]?.options.speaker[0]?.found).toBe(true);
    expect(t.server.places.device("home", "speaker")).toBeUndefined();
  });

  it("speaks there once it is picked", async () => {
    const choice = await t.server.places.choose("speaker", "kitchen");
    expect(choice).toMatchObject({ device: { name: "Kitchen speaker" }, ready: true });
    expect(t.server.places.device("home", "speaker")?.name).toBe("Kitchen speaker");
    await t.server.speakers.play(
      "home",
      audioStreamOf([{ sampleRate: 24_000, channels: 1, samples: new Int16Array(480) }]),
    );
    expect(speaker.fetched).toHaveLength(1);
  });
});

/** Two Google Homes in config.json; the one picked plays music from a phone as Varys starts. */
describe("a Cast speaker another app plays on", () => {
  let t: TestServer;
  let living: Awaited<ReturnType<typeof fakeSpeaker>>;
  let kitchen: Awaited<ReturnType<typeof fakeSpeaker>>;

  beforeAll(async () => {
    living = await fakeSpeaker({ playing: "music-app" });
    kitchen = await fakeSpeaker();
    const [livingAt, kitchenAt] = await Promise.all([living.where(), kitchen.where()]);
    t = await startTestServer({
      castSpeakers: [{ name: "Living Room speaker" }, { name: "Kitchen speaker" }],
      findCastDevices: async () => [
        { name: "Living Room speaker", ...livingAt },
        { name: "Kitchen speaker", ...kitchenAt },
      ],
      places: { home: { devices: "all", folders: "all", speaker: "Living Room speaker" } },
    });
  });
  afterAll(async () => {
    await t.cleanup();
    living.server.close();
    kitchen.server.close();
  });

  it("is left alone while it plays, and is the place's speaker again once it stops", async () => {
    // The picked speaker would speak, but the music there isn't cut off.
    await expect
      .poll(() => t.server.places.device("home", "speaker")?.name)
      .toBe("Kitchen speaker");
    await t.server.speakers.play(
      "home",
      audioStreamOf([{ sampleRate: 24_000, channels: 1, samples: new Int16Array(480) }]),
    );
    expect(kitchen.fetched).toHaveLength(1);
    expect(living.fetched).toHaveLength(0);

    living.play(undefined);
    await expect
      .poll(() => t.server.places.device("home", "speaker")?.name)
      .toBe("Living Room speaker");
  });
});

/** A Google Home renamed in the Google Home app since config.json last named it. */
describe("a Cast speaker renamed since config.json named it", () => {
  let t: TestServer;
  let speaker: Awaited<ReturnType<typeof fakeSpeaker>>;
  const kept: CastSpeakerNews[] = [];

  beforeAll(async () => {
    speaker = await fakeSpeaker();
    const where = await speaker.where();
    t = await startTestServer({
      castSpeakers: [{ name: "TV speaker", id: "0f1e2d" }],
      places: { home: { devices: "all", folders: "all", speaker: "TV speaker" } },
      findCastDevices: async () => [{ name: "Den speaker", ...where, id: "0f1e2d" }],
      keepCastSpeaker: async (news) => {
        kept.push(news);
      },
    });
  });
  afterAll(async () => {
    await t.cleanup();
    speaker.server.close();
  });

  it("is still the place's speaker, under its new name", async () => {
    await expect.poll(() => t.server.places.device("home", "speaker")?.name).toBe("Den speaker");
    expect(t.server.places.list()[0]?.chosen.speaker).toBe("Den speaker");
    expect(t.server.castSpeakers()).toEqual([
      { id: "cast-0f1e2d", name: "Den speaker", namedByDevice: true },
    ]);
    expect(kept).toEqual([
      {
        id: "0f1e2d",
        name: "Den speaker",
        deviceId: "cast-0f1e2d",
        listed: true,
        before: { name: "TV speaker", deviceId: "cast-0f1e2d" },
      },
    ]);
  });

  it("keeps a new pick by its id", async () => {
    await t.server.places.choose("speaker", undefined);
    const choice = await t.server.places.choose("speaker", "den");
    expect(choice.device?.id).toBe("cast-0f1e2d");
    expect(t.server.places.list()[0]?.chosen.speaker).toBe("Den speaker");
  });
});
