import { describe, expect, it } from "vitest";
import type { FrameSource } from "../../src/core/providers.js";
import {
  createSightings,
  maxSightChecks,
  maxSightFailures,
  pictureChanged,
  type Sighting,
} from "../../src/senses/sightings.js";
import { decodeJpeg, encodeJpeg } from "../../src/vision/image.js";
import { thumbnail } from "../../src/vision/key-frames.js";
import type { PictureLook } from "../../src/vision/picture-host.js";
import { picturesHere } from "../../src/vision/pictures.js";

/** A hallway: a soft gradient, with a bright box where `box` says, e.g. a package by the door. */
function scene(box?: { x: number; y: number }): Uint8Array {
  const width = 320;
  const height = 180;
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBox =
        box !== undefined && x >= box.x && x < box.x + 40 && y >= box.y && y < box.y + 40;
      const value = inBox ? 230 : 60 + Math.round((x / width) * 60);
      data.set([value, value, value], (y * width + x) * 3);
    }
  }
  return encodeJpeg({ width, height, data }, 90);
}

const empty = scene();
const parcel = scene({ x: 200, y: 120 });
const person = scene({ x: 60, y: 20 });

const wait: Sighting = {
  id: "w1",
  event: "seen_package_by_front_door",
  see: "a package by the front door",
  place: "hall",
};

function harness(answers: boolean[] = []) {
  let frame: Uint8Array | undefined = empty;
  let clock = 0;
  let wanted: Sighting[] = [wait];
  const asked: string[] = [];
  const seen: string[] = [];
  const gaveUp: { id: string; failing?: string }[] = [];
  const lines: string[] = [];
  const traced: string[] = [];
  let decoded = 0;
  const looks = new Map<Uint8Array, Promise<PictureLook>>();
  const frames: FrameSource = {
    latestFrame: async () => {
      if (frame === undefined) throw new Error("no frame yet");
      return frame;
    },
  };
  const sightings = createSightings({
    wanted: () => wanted,
    frames,
    judge: async (see, place) => {
      asked.push(`${place}: ${see}`);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("the run failed");
      return answer;
    },
    seen: (sighting) => seen.push(sighting.id),
    gaveUp: (sighting, failing) => {
      gaveUp.push({ id: sighting.id, ...(failing === undefined ? {} : { failing }) });
      wanted = wanted.filter((each) => each.id !== sighting.id);
    },
    nameOf: (place) => (place === "hall" ? "Hall" : place),
    log: (line) => lines.push(line),
    trace: (line) => traced.push(line),
    now: () => clock,
    pictures: {
      ...picturesHere,
      look: (jpeg) => {
        decoded += 1;
        // The same frame looks the same every time: decoding each one once keeps the long runs of
        // samples below quick.
        const look = looks.get(jpeg) ?? picturesHere.look(jpeg);
        looks.set(jpeg, look);
        return look;
      },
    },
  });
  return {
    sightings,
    decoded: () => decoded,
    asked,
    seen,
    gaveUp,
    lines,
    traced,
    show: (next: Uint8Array | undefined) => {
      frame = next;
    },
    later: (ms: number) => {
      clock += ms;
    },
    callOff: () => {
      wanted = [];
    },
  };
}

describe("waiting to see something described in words", () => {
  it("tells a new thing in view from the same picture with the camera's exposure changed", () => {
    const thumb = (jpeg: Uint8Array) => thumbnail(decodeJpeg(jpeg));
    const brighter = decodeJpeg(empty);
    for (let index = 0; index < brighter.data.length; index++) {
      brighter.data[index] = Math.min(255, (brighter.data[index] as number) + 40);
    }
    expect(pictureChanged(thumb(empty), thumb(parcel))).toBe(true);
    expect(pictureChanged(thumb(empty), thumb(scene()))).toBe(false);
    expect(pictureChanged(thumb(empty), thumbnail(brighter))).toBe(false);
  });

  it("decodes each sample where it is told to, away from Varys's voice", async () => {
    const { sightings, decoded, later } = harness([false]);
    await sightings.look();
    later(5_000);
    await sightings.look();
    expect(decoded()).toBe(2);
  });

  it("looks once right away, then not again while the picture stays the same", async () => {
    const { sightings, asked, traced, later } = harness([false]);
    await sightings.look();
    expect(asked).toEqual(["hall: a package by the front door"]);
    expect(traced).toEqual(["looked in Hall for a package by the front door: no"]);
    for (let step = 0; step < 20; step++) {
      later(60_000);
      await sightings.look();
    }
    expect(asked).toHaveLength(1);
  });

  it("asks about a changed picture once it has settled, and fires on yes", async () => {
    const { sightings, asked, seen, show, later } = harness([false, true]);
    await sightings.look();
    later(60_000);
    show(parcel);
    // Still moving: the box only just appeared.
    await sightings.look();
    expect(asked).toHaveLength(1);
    later(5_000);
    await sightings.look();
    expect(asked).toHaveLength(2);
    expect(seen).toEqual(["w1"]);
  });

  it("asks at most every 30 s, and less often after each no in a row", async () => {
    const { sightings, asked, show, later } = harness([false, false, false, false]);
    await sightings.look();
    // Something new settles 10 s later: too soon to ask again.
    show(person);
    later(5_000);
    await sightings.look();
    later(5_000);
    await sightings.look();
    expect(asked).toHaveLength(1);
    later(20_000);
    await sightings.look();
    expect(asked).toHaveLength(2);
    // Two noes in a row: the next question waits a minute.
    show(parcel);
    later(5_000);
    await sightings.look();
    later(25_000);
    await sightings.look();
    expect(asked).toHaveLength(2);
    later(30_000);
    await sightings.look();
    expect(asked).toHaveLength(3);
  });

  it("stops looking after as many questions as a wait may ask, and says so", async () => {
    const { sightings, asked, gaveUp, lines, show, later } = harness(
      Array.from({ length: maxSightChecks + 5 }, () => false),
    );
    for (let step = 0; step < maxSightChecks + 5; step++) {
      show(step % 2 === 0 ? empty : parcel);
      later(5 * 60_000);
      await sightings.look();
      later(5_000);
      await sightings.look();
    }
    expect(asked).toHaveLength(maxSightChecks);
    expect(gaveUp).toEqual([{ id: "w1" }]);
    expect(lines).toEqual([
      `stopped looking for a package by the front door in Hall: asked ${maxSightChecks} times without seeing it`,
    ]);
  });

  it("tries again later when the camera sends nothing or the run fails, saying so once", async () => {
    const { sightings, asked, lines, traced, show, later } = harness();
    show(undefined);
    await sightings.look();
    expect(asked).toEqual([]);
    show(empty);
    await sightings.look();
    expect(asked).toHaveLength(1);
    expect(lines).toEqual([
      "couldn't tell whether Hall shows a package by the front door: the run failed",
    ]);
    later(30_000);
    await sightings.look();
    expect(asked).toHaveLength(2);
    expect(lines).toHaveLength(1);
    expect(traced.at(-1)).toContain("the run failed");
  });

  it("asks less and less often while the agent can't answer, then stops and says why, once", async () => {
    const { sightings, asked, lines, gaveUp, later } = harness();
    const times: number[] = [];
    let clock = 0;
    for (let step = 0; step < 2_000 && gaveUp.length === 0; step++) {
      const before = asked.length;
      await sightings.look();
      if (asked.length > before) times.push(clock);
      later(5_000);
      clock += 5_000;
    }
    const gaps = times.slice(1).map((time, index) => (time - (times[index] as number)) / 1000);
    // The same picture each time: it is asked again only because the question failed.
    expect(gaps.slice(0, 6)).toEqual([30, 60, 120, 240, 300, 300]);
    expect(asked).toHaveLength(maxSightFailures);
    expect(gaveUp).toEqual([{ id: "w1", failing: "the run failed" }]);
    expect(lines).toEqual([
      "couldn't tell whether Hall shows a package by the front door: the run failed",
      `stopped looking for a package by the front door in Hall: couldn't ask ${maxSightFailures} times in a row`,
    ]);
  });

  it("doesn't fire a wait called off while the agent looked", async () => {
    const { sightings, seen, callOff } = harness([true]);
    const looking = sightings.look();
    callOff();
    await looking;
    expect(seen).toEqual([]);
  });
});
