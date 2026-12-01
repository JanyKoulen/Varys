import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNewDevices } from "../../src/app/new-devices.js";
import type { PlaceState, PoolDevice } from "../../src/server/places.js";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "varys-new-devices-"));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const mini: PoolDevice = {
  id: "cast-mini",
  name: "Hall speaker",
  found: true,
  model: "Google Home Mini",
};
const tv: PoolDevice = { id: "cast-tv", name: 'Living room 55" screen', found: true, model: "TV" };
const kitchen: PoolDevice = {
  id: "cast-kitchen",
  name: "Kitchen",
  found: true,
  model: "Google Nest Mini",
};

/** A home whose speakers are these, the Mini picked as its speaker. */
function home(speakers: PoolDevice[]) {
  let state: PlaceState = {
    id: "home",
    name: "Home",
    chosen: { speaker: "Hall speaker" },
    using: { speaker: mini },
    options: { microphone: [], camera: [], speaker: speakers },
  };
  const chosen: string[] = [];
  return {
    chosen,
    set(speakers: PoolDevice[]) {
      state = { ...state, options: { ...state.options, speaker: speakers } };
    },
    places: {
      list: () => [state],
      choose: async (_role: string, ref: string | undefined) => {
        chosen.push(ref ?? "");
        return { place: "home", ready: true };
      },
    },
  };
}

/** Varys with a clock, answering each question with the next of `answers`. */
function varys(places: ReturnType<typeof home>["places"], answers: string[] = []) {
  let time = Date.UTC(2026, 11, 1, 12);
  const asked: string[] = [];
  const said: string[] = [];
  const devices = createNewDevices({
    places,
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    say: async (text) => {
      said.push(text);
    },
    file: join(folder, "known-devices.json"),
    log: () => {},
    now: () => time,
    pauseMs: 0,
  });
  return {
    devices,
    asked,
    said,
    pass(ms: number) {
      time += ms;
    },
  };
}

const minutes = (count: number) => count * 60_000;
const hours = (count: number) => count * 60 * 60_000;

describe("devices new to the home", () => {
  it("takes what it finds in its first minutes as the home's, and never offers it", async () => {
    const house = home([mini, tv]);
    const v = varys(house.places, ["yes"]);
    await v.devices.look();
    v.pass(minutes(11));
    await v.devices.look();
    await v.devices.afterConversation("mac");
    expect(v.asked).toEqual([]);
    const kept = JSON.parse(await readFile(join(folder, "known-devices.json"), "utf8"));
    expect(kept.devices["cast-tv"]).toMatchObject({ home: true });
  });

  it("offers a device that comes later, by its model, once, and uses it on a yes", async () => {
    const house = home([mini, tv]);
    const v = varys(house.places, ["yes please"]);
    await v.devices.look();
    v.pass(minutes(11));
    await v.devices.look();
    house.set([mini, tv, kitchen]);
    await v.devices.afterConversation("mac");
    expect(v.asked).toEqual([
      "By the way, I see a new Google Nest Mini on the Wi-Fi, called Kitchen. Want me to talk through it?",
    ]);
    expect(house.chosen).toEqual(["cast-kitchen"]);
    expect(v.said).toEqual(["Okay, I'll talk through Kitchen from now on."]);
    v.pass(hours(30));
    await v.devices.afterConversation("mac");
    expect(v.asked).toHaveLength(1);
  });

  it("keeps a no, and never asks about that device again", async () => {
    const house = home([mini]);
    const v = varys(house.places, ["no thanks"]);
    await v.devices.look();
    v.pass(minutes(11));
    house.set([mini, kitchen]);
    await v.devices.afterConversation("mac");
    expect(v.said).toEqual(["Okay, I'll leave it."]);
    expect(house.chosen).toEqual([]);
    v.pass(hours(48));
    await v.devices.afterConversation("mac");
    expect(v.asked).toHaveLength(1);
  });

  it("asks once more another day when nobody answered, then stays quiet", async () => {
    const house = home([mini]);
    const v = varys(house.places);
    await v.devices.look();
    v.pass(minutes(11));
    house.set([mini, kitchen]);
    await v.devices.afterConversation("mac");
    v.pass(hours(2));
    await v.devices.afterConversation("mac");
    expect(v.asked).toHaveLength(1);
    v.pass(hours(21));
    await v.devices.afterConversation("mac");
    v.pass(hours(48));
    await v.devices.afterConversation("mac");
    expect(v.asked).toHaveLength(2);
  });

  it("remembers the home across restarts, counting only the time Varys runs", async () => {
    const house = home([mini]);
    const first = varys(house.places);
    await first.devices.look();
    first.pass(minutes(4));
    await first.devices.look();
    // Off for days, then on: it still learns the home for the minutes that are left.
    const second = varys(house.places);
    second.pass(hours(72));
    house.set([mini, tv]);
    await second.devices.look();
    second.pass(minutes(11));
    await second.devices.look();
    house.set([mini, tv, kitchen]);
    await second.devices.afterConversation("mac");
    expect(second.asked).toEqual([expect.stringContaining("called Kitchen")]);
  });

  it("starts over from a file it can't read", async () => {
    await writeFile(join(folder, "known-devices.json"), "{not json");
    const house = home([mini, tv]);
    const v = varys(house.places);
    await v.devices.look();
    v.pass(minutes(11));
    await v.devices.afterConversation("mac");
    expect(v.asked).toEqual([]);
  });
});
