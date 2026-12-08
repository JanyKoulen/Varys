import { describe, expect, it } from "vitest";
import type { PersonDetection } from "../../src/core/providers.js";
import type { Sensed } from "../../src/senses/moment.js";
import {
  createObserver,
  describeObservation,
  type Look,
  type ObservationParts,
  offset,
  thinPictures,
} from "../../src/senses/observation.js";
import { jpegSize } from "../../src/sensors/jpeg-size.js";
import { encodeJpeg, type RgbImage } from "../../src/vision/image.js";
import { thumbnail } from "../../src/vision/key-frames.js";
import { picturesHere } from "../../src/vision/pictures.js";

const width = 64;
const height = 36;
const start = new Date(2026, 10, 11, 21, 40, 0).getTime();

/** A grey room with a dark block whose top is at `y`. */
function scene(y: number): RgbImage {
  const data = new Uint8Array(width * height * 3).fill(180);
  for (let row = y; row < y + 10; row += 1) {
    for (let column = 26; column < 38; column += 1)
      data.fill(40, (row * width + column) * 3, (row * width + column) * 3 + 3);
  }
  return { width, height, data };
}

const jpegs = new Map<number, Uint8Array>();
const jpegAt = (y: number) => {
  const cached = jpegs.get(y);
  if (cached !== undefined) return cached;
  const made = encodeJpeg(scene(y), 90);
  jpegs.set(y, made);
  return made;
};

interface Setup {
  /** Where the block is at a time into the watch; undefined sends no new frame. */
  position: (ms: number) => number;
  person?: (ms: number) => boolean;
  overrides?: Partial<ObservationParts>;
}

function setup({ position, person, overrides = {} }: Setup) {
  let time = start;
  const listeners = new Set<(place: string, detection: PersonDetection) => void>();
  const observer = createObserver({
    places: {
      list: () => [
        {
          id: "home",
          name: "home",
          using: {
            camera: { id: "phone", name: "Kitchen phone" },
            microphone: { id: "mac", name: "MacBook microphone" },
          },
        },
      ],
    },
    frames: { latestFrame: async () => jpegAt(Math.round(position(time - start))) },
    sensorStatus: () => ({ camera: true, microphone: true }),
    detections: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    faces: {
      ready: () => true,
      boxes: () =>
        person?.(time - start) === true
          ? [{ box: { x: 0, y: 0, width: 1, height: 1 }, you: true }]
          : [],
    },
    hearing: () => (time - start < 60_000 ? ["music", "speech"] : ["music"]),
    sensed: () => [
      { at: start + 30_000, place: "home", name: "doorbell", text: "heard a doorbell" },
    ],
    now: () => time,
    // Each wait moves the clock on, and the detector checks the frame meanwhile.
    sleep: async (ms) => {
      time += Math.max(ms, 1);
      for (const listener of listeners) {
        listener("home", { person: person?.(time - start) ?? false, score: 0.9 });
      }
    },
    everyMs: 250,
    ...overrides,
  });
  return { observer, listeners };
}

describe("watching a place for a while", () => {
  it("sums up who was there, how it moved and what was heard, with the frames that differ most", async () => {
    // Still for 20 s, then up and down every 3 s for 60 s, then still again.
    const position = (ms: number) =>
      ms < 20_000 || ms >= 80_000 ? 2 : 13 - 11 * Math.cos((2 * Math.PI * (ms - 20_000)) / 3000);
    const { observer, listeners } = setup({ position, person: (ms) => ms >= 10_000 });
    const result = await observer.observe({ seconds: 100, frames: 4 });
    const lines = result.text.split("\n");
    expect(lines[0]).toBe(
      "Watched home for 1:40 (21:40:00 to 21:41:40) through Kitchen phone and MacBook microphone.",
    );
    expect(lines).toContain(
      "- People: someone in view about 1:30 of 1:40, between 0:10 and 1:40; the user, by face, most of the time.",
    );
    const movement = lines.find((line) => line.startsWith("- Movement")) ?? "";
    expect(movement).toMatch(/^- Movement, each digit 5 s from 0 still to 9 a lot: 0 0 0 0 [1-9]/);
    expect(movement).toMatch(/moving between 0:2\d and 1:2\d\.$/);
    const repeat = lines.find((line) => line.startsWith("- Repeated movement")) ?? "";
    expect(repeat).toMatch(
      /^- Repeated movement: about (19|20|21) times, one every (2\.9|3\.0|3\.1) s/,
    );
    expect(lines).toContain("- Heard: music most of the time, speech most of the time.");
    expect(lines).toContain("- Noticed: heard a doorbell at 0:30.");
    expect(result.frames.length).toBeGreaterThanOrEqual(2);
    // The detector hadn't checked yet at the very start.
    expect(result.frames[0]?.note).toBe("0:00 (21:40:00): still");
    expect(result.frames.at(-1)?.note).toMatch(/someone in view \(the user\)/);
    expect(lines.at(-1)).toMatch(/^- Frames: \d that differ most from each other, at 0:00, /);
    // It stops listening to the detector when done.
    expect(listeners.size).toBe(0);
  });

  it("gives one frame when nothing changed, and stops when the caller hangs up", async () => {
    const { observer } = setup({ position: () => 5 });
    const still = await observer.observe({ seconds: 30, frames: 4 });
    expect(still.frames).toHaveLength(1);
    expect(still.text).toContain("still the whole time.");
    expect(still.text).toContain("- People: nobody in view.");
    expect(still.text).toContain("- Frames: 1, at 0:00; the view barely changed.");
    const stop = new AbortController();
    stop.abort();
    const stopped = await observer.observe({ seconds: 30, frames: 4 }, stop.signal);
    expect(stopped.text).toContain("Stopped early, 0:30 was asked.");
    const summary = await observer.observe({ seconds: 10, frames: 0 });
    expect(summary.frames).toEqual([]);
    expect(summary.text).not.toContain("Frames");
  });

  it("ends when the user says they are done, and says why", async () => {
    let watching: boolean[] = [];
    let ended = 0;
    const { observer } = setup({
      position: () => 5,
      // Ten seconds in, the user says they are done.
      person: (ms) => {
        if (ms >= 10_000 && ended === 0) {
          watching = [observer.active()];
          ended = observer.end('the user said "I\'m done"');
        }
        return false;
      },
    });
    expect(observer.active()).toBe(false);
    const result = await observer.observe({ seconds: 30, frames: 4 });
    expect(watching).toEqual([true]);
    expect(ended).toBe(1);
    expect(observer.active()).toBe(false);
    expect(result.text.split("\n")[0]).toMatch(
      /^Watched home for 0:1\d .* Ended early, 0:30 was asked: the user said "I'm done"\.$/,
    );
    // Nothing is left to end once the watch is over.
    expect(observer.end("again")).toBe(0);
  });

  it("keeps fewer pictures on a long watch, and watches by ear alone without a camera", async () => {
    let size = 0;
    const { observer } = setup({
      position: (ms) => (Math.floor(ms / 250) % 2 === 0 ? 2 : 20),
      overrides: { maxKeptBytes: 20_000 },
    });
    size = jpegAt(2).length;
    const result = await observer.observe({ seconds: 20, frames: 4 });
    expect(result.frames.length).toBeGreaterThan(0);
    expect(size).toBeLessThan(20_000);

    const blind = setup({
      position: () => 2,
      overrides: { sensorStatus: () => ({ camera: false, microphone: true }) },
    });
    const heard = await blind.observer.observe({ seconds: 10, frames: 4 });
    expect(heard.text).toContain("through MacBook microphone.");
    expect(heard.text).toContain("- Camera: none on, so only sounds.");
    expect(heard.text).toContain("- Heard: music most of the time, speech most of the time.");
    expect(heard.frames).toEqual([]);
  });

  it("says why it can't watch", async () => {
    const off = setup({
      position: () => 2,
      overrides: { sensorStatus: () => ({ camera: false, microphone: false }) },
    });
    await expect(off.observer.observe({ seconds: 10, frames: 1 })).rejects.toThrow(
      "Nothing to watch with in home: no camera or microphone is on.",
    );
    await expect(
      setup({ position: () => 2 }).observer.observe({ place: "attic", seconds: 10, frames: 1 }),
    ).rejects.toThrow("There is no place called attic; there is home.");
    await expect(
      setup({ position: () => 2, overrides: { places: { list: () => [] } } }).observer.observe({
        seconds: 10,
        frames: 1,
      }),
    ).rejects.toThrow("no places");
  });
});

describe("watching the screen", () => {
  /**
   * A screen that shows Mail for 20 s, then Numbers, with the user typing now and then; each
   * app's screen is a different picture, and Numbers' changes as the user types.
   */
  function screenSetup(overrides: Partial<ObservationParts> = {}) {
    let time = start;
    let captures = 0;
    const appAt = (ms: number) => (ms < 20_000 ? "Mail" : "Numbers");
    const { observer } = setup({
      position: () => 2,
      overrides: {
        now: () => time,
        sleep: async (ms) => {
          time += Math.max(ms, 1);
        },
        screen: {
          capture: async () => {
            captures += 1;
            const ms = time - start;
            return jpegAt(ms < 20_000 ? 2 : 10 + Math.floor((ms - 20_000) / 10_000) * 6);
          },
          frontApp: async () => appAt(time - start),
          // Typing for a second every 5 s.
          idleMs: async () => (time - start) % 5000,
        },
        ...overrides,
      },
    });
    return { observer, captures: () => captures };
  }

  it("says which app was in front when, with the pictures that differ most", async () => {
    const { observer, captures } = screenSetup();
    const result = await observer.observe({ screen: true, seconds: 40, frames: 8 });
    const lines = result.text.split("\n");
    expect(lines[0]).toBe("Watched the screen for 0:40 (21:40:00 to 21:40:40).");
    expect(lines).toContain("- In front: Mail at 0:00, Numbers at 0:20.");
    expect(lines).toContain("- Pictures: 3, taken as the screen changed.");
    expect(result.frames.map((frame) => frame.note)).toEqual([
      "0:00 (21:40:00): Mail in front",
      "0:20 (21:40:20): Numbers in front",
      "0:30 (21:40:30): Numbers in front",
    ]);
    // A picture when the app changes, after the user typed, and every 10 s at least: far
    // fewer than one a second.
    expect(captures()).toBeLessThan(20);
  });

  it("keeps what the user says while watching, at the moment they said it", async () => {
    let time = start;
    const said: [number, string][] = [
      [5000, "These are the agency's invoices."],
      [12_000, `then it goes ${"here ".repeat(200)}`],
    ];
    const { observer } = screenSetup({
      now: () => time,
      sleep: async (ms) => {
        time += Math.max(ms, 1);
        const next = said[0];
        if (next !== undefined && time - start >= next[0]) {
          said.shift();
          expect(observer.note(`  ${next[1]}  `)).toBe(1);
        }
      },
    });
    expect(observer.note("nobody watches")).toBe(0);
    const result = await observer.observe({ screen: true, seconds: 20, frames: 2 });
    const line = result.text.split("\n").find((each) => each.startsWith("- Said:")) ?? "";
    expect(line).toMatch(
      /^- Said: 0:05 "These are the agency's invoices\."; 0:12 "then it goes here/,
    );
    // One long stretch of words is cut short.
    expect(line.length).toBeLessThan(500);
    expect(observer.note("after it ended")).toBe(0);
  });

  it("ends when the user is done, and says why it can't watch", async () => {
    let ended = 0;
    const { observer } = screenSetup({
      screen: {
        capture: async () => jpegAt(2),
        frontApp: async () => {
          if (ended === 0 && observer.active()) ended = observer.end('the user said "done"');
          return undefined;
        },
        idleMs: async () => undefined,
      },
    });
    const done = await observer.observe({ screen: true, seconds: 60, frames: 8 });
    expect(ended).toBe(1);
    expect(done.text).toContain('Ended early, 1:00 was asked: the user said "done".');
    expect(done.text).toContain("- In front: can't tell which app.");
    expect(done.text).toContain("- Pictures: 1; the screen didn't change.");

    const none = setup({ position: () => 2 });
    await expect(none.observer.observe({ screen: true, seconds: 10, frames: 1 })).rejects.toThrow(
      "Varys can't see this computer's screen.",
    );
    const refused = screenSetup({
      screen: {
        capture: async () => jpegAt(2),
        frontApp: async () => undefined,
        idleMs: async () => undefined,
        refusal: async () => "Varys isn't allowed to see the screen",
      },
    });
    await expect(
      refused.observer.observe({ screen: true, seconds: 10, frames: 1 }),
    ).rejects.toThrow("Varys isn't allowed to see the screen");
    const blank = screenSetup({
      screen: {
        capture: async () => undefined,
        frontApp: async () => undefined,
        idleMs: async () => undefined,
      },
    });
    await expect(blank.observer.observe({ screen: true, seconds: 10, frames: 1 })).rejects.toThrow(
      "Varys can't take a picture of the screen on this computer.",
    );
    const failing = screenSetup({
      screen: {
        capture: async () => {
          throw new Error("screencapture failed: no display");
        },
        frontApp: async () => undefined,
        idleMs: async () => undefined,
      },
    });
    await expect(
      failing.observer.observe({ screen: true, seconds: 10, frames: 1 }),
    ).rejects.toThrow("screencapture failed: no display");
    expect(failing.observer.active()).toBe(false);
  });
});

describe("watching a big screen", () => {
  it("sends an agent pictures of a big screen made the size of any other", async () => {
    // As grim takes a screen on Wayland, at its own size: wider than the pictures agents get.
    const big = encodeJpeg(
      { width: 1920, height: 1080, data: new Uint8Array(1920 * 1080 * 3).fill(200) },
      60,
    );
    let time = start;
    const { observer } = setup({
      position: () => 2,
      overrides: {
        now: () => time,
        sleep: async (ms) => {
          time += Math.max(ms, 1);
        },
        screen: {
          capture: async () => big,
          frontApp: async () => undefined,
          idleMs: async () => undefined,
        },
      },
    });
    const result = await observer.observe({ screen: true, seconds: 5, frames: 1 });
    const picture = result.frames[0]?.jpeg ?? new Uint8Array();
    expect(jpegSize(picture)).toEqual({ width: 1600, height: 900 });
  });

  it("says why it can't look at a screen whose pictures are too big", async () => {
    const { observer } = setup({
      position: () => 2,
      overrides: {
        screen: {
          capture: async () => jpegAt(2),
          frontApp: async () => undefined,
          idleMs: async () => undefined,
        },
        pictures: {
          ...picturesHere,
          look: async () => {
            throw new Error(
              "the picture is 10240 × 4320, more than the 24 megapixels Varys can look at",
            );
          },
        },
      },
    });
    await expect(observer.observe({ screen: true, seconds: 10, frames: 1 })).rejects.toThrow(
      "Varys can't look at the screen: the picture is 10240 × 4320, more than the 24 megapixels Varys can look at.",
    );
    expect(observer.active()).toBe(false);
  });
});

describe("the summary of a watch", () => {
  const look = (at: number, extra: Partial<Look> = {}): Look => ({
    at: start + at,
    thumb: thumbnail(scene(2)),
    faces: 0,
    you: false,
    ...extra,
  });
  const base = {
    place: "home",
    start,
    end: start + 60_000,
    asked: 60_000,
    frames: 4,
    camera: "Desk camera",
    microphone: "MacBook microphone",
    listens: [{ at: start, labels: undefined }],
    detects: true,
    knowsFace: false,
    sensed: [] as Sensed[],
  };

  it("says what it couldn't tell", () => {
    const text = describeObservation({
      ...base,
      looks: [look(0, { person: true }), look(1000, { person: true, motion: 0.4 })],
    }).text;
    expect(text).toContain(
      "- People: someone in view the whole time; Varys doesn't know the user's face yet.",
    );
    expect(text).toContain("- Heard: can't tell, sounds are off.");
    expect(describeObservation({ ...base, detects: false, looks: [look(0)] }).text).toContain(
      "- People: can't tell, person detection is off.",
    );
    expect(describeObservation({ ...base, looks: [] }).text).toContain(
      "- Camera: no picture came.",
    );
    expect(
      describeObservation({
        ...base,
        knowsFace: true,
        looks: [look(0, { person: true, faces: 1 }), look(500, { person: true, faces: 1 })],
      }).text,
    ).toContain("the faces seen aren't the user's.");
  });

  it("says when it saw movement but no repeat stood out in it", () => {
    // Moving about for 20 s, one place after another, never the same way twice.
    const places = [2, 20, 8, 25, 4, 14, 26, 0, 18, 10, 24, 6, 16, 3, 21, 12, 26, 1, 19, 9, 23];
    const looks = places.map((y, index) =>
      look(index * 1000, { thumb: thumbnail(scene(y)), motion: index === 0 ? 0 : 6 }),
    );
    expect(describeObservation({ ...base, looks }).text).toContain(
      "- Repeated movement: none that stood out.",
    );
  });

  it("lets go of every other picture when too many are kept", () => {
    const looks = [0, 1, 2, 3, 4].map((index) =>
      look(index * 1000, index === 2 ? {} : { jpeg: new Uint8Array(10) }),
    );
    expect(thinPictures(looks)).toBe(20);
    expect(looks.map((each) => each.jpeg !== undefined)).toEqual([true, false, false, true, false]);
  });

  it("writes times into the watch as minutes and seconds", () => {
    expect(offset(0)).toBe("0:00");
    expect(offset(61_400)).toBe("1:01");
    expect(offset(600_000)).toBe("10:00");
  });
});
