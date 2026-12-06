import { describe, expect, it } from "vitest";
import { createConductor } from "../../src/conversation/conductor.js";
import type { SeenFace } from "../../src/core/providers.js";
import { createFacesInView } from "../../src/senses/faces-in-view.js";
import {
  createLessons,
  faceProblem,
  type LessonPlace,
  type LessonsParts,
  type LessonUpdate,
} from "../../src/senses/lessons.js";
import { createPeople } from "../../src/vision/people.js";
import { createYourFace } from "../../src/vision/your-face.js";
import type { Utterance } from "../../src/voice/hearing.js";
import { createYourVoice, type Embedder } from "../../src/voice/your-voice.js";
import { faceOf } from "../vision/fixtures.js";

// Each fake speaker fills its audio with its own value; the fake model points each its own way.
const voices: Record<number, number[]> = { 100: [1, 0, 0], 200: [0, 1, 0] };
const embedder: Embedder = {
  embed: (samples) =>
    Float32Array.from(voices[Math.round((samples[0] ?? 0) * 0x8000)] ?? [0, 0, 1]),
};

function utterance(
  speaker: number,
  ms: number,
  options: { startedAt?: number; close?: boolean } = {},
): Utterance {
  const speech = [new Int16Array(16 * ms).fill(speaker)];
  return {
    startedAt: options.startedAt ?? 2000,
    endedAt: (options.startedAt ?? 2000) + ms,
    close: options.close ?? true,
    voice: "unknown",
    mine: true,
    busyRoom: false,
    audio: speech,
    speech,
  };
}

function seen(who: number, options: { size?: number; turn?: number } = {}): SeenFace {
  return { size: options.size ?? 120, turn: options.turn ?? 0, embedding: faceOf(who) };
}

const home: LessonPlace = { id: "home", name: "Home", microphone: true, camera: true };
const garage: LessonPlace = { id: "garage", name: "Garage", microphone: true, camera: false };

/** Lessons with a voice and a face to learn, at a desk whose clock the test moves on. */
function setup(overrides: Partial<LessonsParts> = {}) {
  let clock = 1000;
  const conductor = createConductor();
  const voice = createYourVoice({ file: "voice.json", embedder, save: async () => {} });
  const face = createYourFace({
    file: "face.json",
    now: () => new Date(clock),
    save: async () => {},
  });
  const people = createPeople({
    file: "people.json",
    now: () => new Date(clock),
    save: async () => {},
  });
  const faces = createFacesInView(face, people);
  const said: [string, string][] = [];
  const tones: string[] = [];
  const logged: string[] = [];
  const lessons = createLessons({
    voice: () => voice,
    faces: () => ({ faces, loading: false }),
    people,
    conductor,
    places: () => [home, garage],
    say: async (text, place) => {
      said.push([text, place]);
    },
    speaking: () => false,
    done: (place) => tones.push(place),
    log: (line) => logged.push(line),
    now: () => clock,
    ...overrides,
  });
  return {
    lessons,
    conductor,
    voice,
    face,
    faces,
    people,
    said,
    tones,
    logged,
    pass: (ms: number) => {
      clock += ms;
    },
    at: () => clock,
  };
}

/** Gives a lesson and resolves once it is listening or looking. */
async function started(
  lessons: ReturnType<typeof setup>["lessons"],
  request: Parameters<ReturnType<typeof setup>["lessons"]["give"]>[0],
  signal = new AbortController().signal,
) {
  const updates: LessonUpdate[] = [];
  const giving = lessons.give(request, (update) => updates.push(update), signal);
  await expect.poll(() => updates.some((update) => update.started)).toBe(true);
  return { giving, updates };
}

describe("lessons", () => {
  it("learns the voice from what the user says next, with the microphone to itself", async () => {
    const desk = setup();
    const { giving, updates } = await started(desk.lessons, {
      what: "voice",
      say: "Talk to me.",
    });
    expect(desk.said).toEqual([["Talk to me.", "home"]]);
    // Neither the wake word nor a conversation hears it meanwhile.
    expect(desk.conductor.mic("home")).toBe("answer");

    // Said before Varys finished asking, or in another place: not for the lesson.
    desk.lessons.heard("home", utterance(100, 2000, { startedAt: 500 }));
    desk.lessons.heard("garage", utterance(200, 2000));
    desk.lessons.heard("home", utterance(100, 2000, { close: false }));
    for (let i = 0; i < 3; i++) desk.lessons.heard("home", utterance(100, 2000));

    expect(await giving).toEqual({
      what: "voice",
      learned: true,
      samples: 3,
      needed: 3,
      text: 'Varys knows your voice now: a TV or another voice no longer gets its attention without "Hey Varys".',
    });
    expect(updates.map((update) => update.note)).toEqual([
      undefined,
      "That was too quiet or far away: speak close to the microphone.",
      "Heard 1 of 3.",
      "Heard 2 of 3.",
      "Heard 3 of 3.",
    ]);
    expect(desk.voice.ready()).toBe(true);
    expect(desk.conductor.mic("home")).toBe("wake word");
    // A lesson Varys spoke for ends with a tone.
    expect(desk.tones).toEqual(["home"]);
    expect(desk.logged).toEqual(["learned your voice on purpose (3 samples)"]);
  });

  it("goes where the user last spoke, and says nothing when the terminal shows the steps", async () => {
    const desk = setup();
    desk.lessons.heard("garage", utterance(100, 2000));
    const { giving } = await started(desk.lessons, { what: "voice" });
    expect(desk.conductor.mic("garage")).toBe("answer");
    for (let i = 0; i < 3; i++) desk.lessons.heard("garage", utterance(100, 2000));
    expect((await giving).learned).toBe(true);
    expect(desk.said).toEqual([]);
    expect(desk.tones).toEqual([]);
  });

  it("doesn't count what was heard while Varys was talking", async () => {
    let talking = true;
    const desk = setup({ speaking: () => talking });
    // Varys's own words finish before it starts listening.
    setTimeout(() => {
      talking = false;
    }, 50);
    const { giving, updates } = await started(desk.lessons, { what: "voice" });
    talking = true;
    desk.lessons.heard("home", utterance(100, 2000));
    talking = false;
    for (let i = 0; i < 3; i++) desk.lessons.heard("home", utterance(100, 2000));
    expect((await giving).learned).toBe(true);
    expect(updates[1]?.note).toBe("Varys was talking then, so that didn't count.");
  });

  it("gives up after a while, keeps nothing, and says why", async () => {
    const quiet = setup({ voiceMs: 50 });
    const nothing = await quiet.lessons.give(
      { what: "voice" },
      () => {},
      new AbortController().signal,
    );
    expect(nothing).toMatchObject({ learned: false, samples: 0 });
    expect(nothing.text).toContain("it heard nothing");

    const desk = setup({ voiceMs: 100 });
    const updates: LessonUpdate[] = [];
    const giving = desk.lessons.give(
      { what: "voice" },
      (update) => updates.push(update),
      new AbortController().signal,
    );
    await expect.poll(() => updates.length).toBe(1);
    desk.lessons.heard("home", utterance(100, 2000));
    const some = await giving;
    expect(some).toMatchObject({ learned: false, samples: 1, needed: 3 });
    expect(some.text).toContain("it heard 1 of 3 clear samples");
    expect(desk.voice.samples()).toBe(0);
    expect(desk.conductor.mic("home")).toBe("wake word");
  });

  it("stops when asked, keeping what it knew", async () => {
    const desk = setup();
    const stop = new AbortController();
    const { giving } = await started(desk.lessons, { what: "voice", say: "Talk." }, stop.signal);
    desk.lessons.heard("home", utterance(100, 2000));
    stop.abort();
    expect(await giving).toMatchObject({
      learned: false,
      text: "Stopped. What Varys knew of your voice is unchanged.",
    });
    expect(desk.voice.samples()).toBe(0);
    expect(desk.tones).toEqual([]);
  });

  it("waits for the voice model while it downloads", async () => {
    const voice = createYourVoice({ file: "voice.json", save: async () => {} });
    const desk = setup({ voice: () => voice });
    const updates: LessonUpdate[] = [];
    const giving = desk.lessons.give(
      { what: "voice" },
      (update) => updates.push(update),
      new AbortController().signal,
    );
    await expect.poll(() => updates[0]?.note).toBe("Getting voice recognition ready…");
    voice.use(embedder);
    await expect.poll(() => updates.some((update) => update.started)).toBe(true);
    for (let i = 0; i < 3; i++) desk.lessons.heard("home", utterance(100, 2000));
    expect((await giving).learned).toBe(true);
  });

  it("says why it can't learn: off, no such place, no device, or a lesson going on", async () => {
    const off = setup({ voice: () => ({ off: "Telling your voice from others is off." }) });
    const signal = new AbortController().signal;
    await expect(off.lessons.give({ what: "voice" }, () => {}, signal)).rejects.toThrow(
      "Telling your voice from others is off.",
    );
    const desk = setup();
    await expect(
      desk.lessons.give({ what: "face", place: "attic" }, () => {}, signal),
    ).rejects.toThrow("There is no place called attic; there is Home, Garage.");
    await expect(
      desk.lessons.give({ what: "face", place: "garage" }, () => {}, signal),
    ).rejects.toThrow("Garage has no camera on to learn from.");
    const blind = setup({ places: () => [garage] });
    await expect(blind.lessons.give({ what: "face" }, () => {}, signal)).rejects.toThrow(
      "No camera is on, so Varys can't learn your face.",
    );
    const { giving } = await started(desk.lessons, { what: "voice" });
    await expect(desk.lessons.give({ what: "face" }, () => {}, signal)).rejects.toThrow(
      "Varys is learning your voice right now.",
    );
    for (let i = 0; i < 3; i++) desk.lessons.heard("home", utterance(100, 2000));
    await giving;
  });

  it("learns the face from a few seconds at the camera, saying what's in the way", async () => {
    const desk = setup();
    const { giving, updates } = await started(desk.lessons, {
      what: "face",
      place: "Home",
      say: "Look at the camera.",
    });
    desk.faces.saw("home", [], desk.at());
    desk.faces.saw("home", [], desk.at());
    desk.faces.saw("home", [seen(1), seen(2)], desk.at());
    desk.faces.saw("home", [seen(1, { size: 40 })], desk.at());
    desk.faces.saw("home", [seen(1, { turn: 0.6 })], desk.at());
    for (let i = 0; i < 5; i++) {
      desk.pass(600);
      desk.faces.saw("home", [seen(1)], desk.at());
    }
    expect(await giving).toEqual({
      what: "face",
      learned: true,
      samples: 5,
      needed: 5,
      text: "Varys knows your face now: it can tell you from others on camera.",
    });
    expect(updates.map((update) => update.note)).toEqual([
      undefined,
      "No face in view: look at the camera.",
      "More than one face in view: only you, please.",
      "Your face is too small to learn: come closer to the camera.",
      "Face the camera, head on.",
      "Seen 1 of 5.",
      "Seen 2 of 5.",
      "Seen 3 of 5.",
      "Seen 4 of 5.",
      "Seen 5 of 5.",
    ]);
    expect(desk.face.ready()).toBe(true);
    expect(desk.said).toEqual([["Look at the camera.", "home"]]);
    expect(desk.tones).toEqual(["home"]);
  });

  it("learns the face of someone the user names, beside the user, and forgets it", async () => {
    const desk = setup();
    // The user's face, from samples a minute apart.
    for (let i = 0; i < 3; i++) {
      desk.face.learn(faceOf(1));
      desk.pass(60_000);
    }
    expect(desk.face.ready()).toBe(true);
    const { giving, updates } = await started(desk.lessons, {
      what: "face",
      name: "Anna",
      say: "Anna, look at the camera.",
    });
    desk.faces.saw("home", [seen(1)], desk.at());
    desk.faces.saw("home", [seen(1), seen(2), seen(3)], desk.at());
    desk.faces.saw("home", [seen(1), seen(2, { size: 40 })], desk.at());
    for (let i = 0; i < 5; i++) {
      desk.pass(600);
      desk.faces.saw("home", [seen(1), seen(2)], desk.at());
    }
    expect(await giving).toMatchObject({
      learned: true,
      text: "Varys knows Anna's face now: it can tell when Anna is on camera.",
    });
    expect(updates.map((update) => update.note).slice(1, 4)).toEqual([
      "Only your face is in view: Anna should look at the camera.",
      "More than one face in view: only Anna, please.",
      "Anna's face is too small to learn: Anna should come closer.",
    ]);
    expect(desk.people.names()).toEqual(["Anna"]);
    // The user is still the user, and Anna is Anna.
    expect(desk.faces.describe("home", desk.at())).toMatch(
      /^Varys recognizes Anna's face \(\d+% sure\) and the user's face, facing the camera\.$/,
    );
    expect(desk.logged).toContain("learned Anna's face on purpose (5 samples)");

    expect(
      await desk.lessons.give({ what: "face", name: "anna", forget: true }, () => {}, signal()),
    ).toMatchObject({ forgot: true, text: "Varys forgot Anna's face." });
    expect(desk.people.names()).toEqual([]);
    await expect(
      desk.lessons.give({ what: "face", name: "Anna", forget: true }, () => {}, signal()),
    ).rejects.toThrow("Varys doesn't remember anyone's face but the user's");
    await expect(
      desk.lessons.give({ what: "voice", name: "Anna" }, () => {}, signal()),
    ).rejects.toThrow("Varys learns only the user's own voice.");
  });

  it("waits for face recognition to download, and says when the camera sent nothing", async () => {
    let loading = true;
    const desk = setup({ faceMs: 100 });
    const faces = createFacesInView(desk.face);
    const waiting = setup({
      faces: () => ({ faces, loading }),
      faceMs: 100,
    });
    const updates: LessonUpdate[] = [];
    const giving = waiting.lessons.give(
      { what: "face" },
      (update) => updates.push(update),
      new AbortController().signal,
    );
    await expect
      .poll(() => updates[0]?.note)
      .toBe("Getting face recognition ready (a one-time download)…");
    loading = false;
    const result = await giving;
    expect(result.learned).toBe(false);
    expect(result.text).toContain("the camera in Home sent nothing");
  });
});

const signal = () => new AbortController().signal;

describe("faceProblem", () => {
  it("passes one close face, head on", () => {
    expect(faceProblem([seen(1)])).toBeUndefined();
    expect(faceProblem([{ size: 120, turn: 0 }])).toBe(
      "Your face is too small to learn: come closer to the camera.",
    );
  });
});
