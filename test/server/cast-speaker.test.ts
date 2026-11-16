import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    expect(t.server.castSpeakers).toEqual([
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
