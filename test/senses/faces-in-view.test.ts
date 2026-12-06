import { describe, expect, it } from "vitest";
import type { SeenFace } from "../../src/core/providers.js";
import { createFacesInView } from "../../src/senses/faces-in-view.js";
import { createPeople } from "../../src/vision/people.js";
import { createYourFace } from "../../src/vision/your-face.js";
import { faceOf } from "../vision/fixtures.js";

function seen(who: number, options: { size?: number; turn?: number } = {}): SeenFace {
  return { size: options.size ?? 120, turn: options.turn ?? 0, embedding: faceOf(who) };
}

/** Faces in view with the user's face (person 1) already learned. */
function knowing() {
  const samples = [0, 1, 2].map((i) => ({ embedding: faceOf(1), at: new Date(i).toISOString() }));
  return createFacesInView(createYourFace({ file: "face.json", samples, save: async () => {} }));
}

describe("createFacesInView", () => {
  it("learns the one face in view while the user speaks", () => {
    let time = 0;
    const yourFace = createYourFace({
      file: "face.json",
      now: () => new Date(time),
      save: async () => {},
    });
    const faces = createFacesInView(yourFace);
    for (let i = 0; i < 3; i++) {
      faces.saw("desk", [seen(1)], time);
      expect(faces.userSpoke("desk", time - 500, time + 1000)).toMatch(/your face/);
      time += 60_000;
    }
    expect(yourFace.ready()).toBe(true);
    expect(faces.describe("desk", time - 59_000)).toBe(
      "Varys recognizes the user's face, facing the camera.",
    );
  });

  it("learns nothing with two faces, a small one or one turned away", () => {
    const faces = createFacesInView(createYourFace({ file: "face.json", save: async () => {} }));
    faces.saw("desk", [seen(1), seen(2)], 1000);
    expect(faces.userSpoke("desk", 500, 2000)).toContain("more than one face");
    faces.saw("hall", [seen(1, { size: 40 })], 1000);
    expect(faces.userSpoke("hall", 500, 2000)).toContain("too far away or turned");
    faces.saw("den", [seen(1, { turn: 0.5 })], 1000);
    expect(faces.userSpoke("den", 500, 2000)).toContain("too far away or turned");
    // Nobody in view: nothing to say.
    faces.saw("lab", [], 1000);
    expect(faces.userSpoke("lab", 500, 2000)).toBeUndefined();
    expect(faces.userSpoke("nowhere", 500, 2000)).toBeUndefined();
  });

  it("says whether it is the user, someone else, or both", () => {
    const faces = knowing();
    faces.saw("desk", [seen(1, { turn: 0.6 })], 0);
    expect(faces.describe("desk", 1000)).toBe(
      "Varys recognizes the user's face, turned away from the camera.",
    );
    faces.saw("desk", [seen(1), seen(2)], 0);
    expect(faces.describe("desk", 1000)).toBe(
      "Varys recognizes the user's face, facing the camera, with 1 other person.",
    );
    faces.saw("desk", [seen(2)], 0);
    expect(faces.describe("desk", 1000)).toBe(
      "Varys doesn't recognize the face in view: it isn't the user.",
    );
    expect(faces.brief("desk", 1000)).toBe("1 other face");
  });

  it("says whether the user faces the camera now", () => {
    const faces = knowing();
    faces.saw("desk", [seen(1)], 0);
    expect(faces.watching("desk", 1000)).toBe("facing");
    // Turned to a phone, or someone else at the screen: not the user looking.
    faces.saw("desk", [seen(1, { turn: 0.6 })], 1000);
    expect(faces.watching("desk", 2000)).toBe("away");
    faces.saw("desk", [seen(2)], 2000);
    expect(faces.watching("desk", 3000)).toBe("away");
    faces.saw("desk", [], 3000);
    expect(faces.watching("desk", 4000)).toBe("away");
    // The camera has sent nothing lately, or never.
    expect(faces.watching("desk", 60_000)).toBeUndefined();
    expect(faces.watching("hall", 0)).toBeUndefined();

    // Before Varys knows the user's face, anyone head on counts.
    const learning = createFacesInView(createYourFace({ file: "face.json", save: async () => {} }));
    learning.saw("desk", [seen(2)], 0);
    expect(learning.watching("desk", 0)).toBe("facing");
    learning.saw("desk", [seen(2, { turn: 0.6 })], 0);
    expect(learning.watching("desk", 0)).toBe("away");
  });

  it("can't tell without a recent face", () => {
    const faces = knowing();
    expect(faces.describe("desk", 0)).toBeUndefined();
    faces.saw("desk", [seen(1)], 0);
    expect(faces.describe("desk", 60_000)).toBeUndefined();
    faces.saw("desk", [{ size: 20, turn: 0 }], 60_000);
    expect(faces.describe("desk", 60_000)).toBeUndefined();
    expect(faces.brief("desk", 60_000)).toBe("1 face too small to tell");
    faces.saw("desk", [], 60_000);
    expect(faces.brief("desk", 60_000)).toBe("no face");
    faces.forget("desk");
    expect(faces.brief("desk", 60_000)).toBeUndefined();
  });

  it("says nothing about who it is until it knows the user's face", () => {
    const faces = createFacesInView(createYourFace({ file: "face.json", save: async () => {} }));
    faces.saw("desk", [seen(2)], 0);
    expect(faces.describe("desk", 0)).toBeUndefined();
    expect(faces.brief("desk", 0)).toBe("1 face, learning yours (0 of 3)");
  });
});

describe("face boxes for the console", () => {
  it("says where each face is and which one is the user's", () => {
    const faces = knowing();
    const box = (x: number) => ({ x, y: 0.2, width: 0.1, height: 0.2 });
    faces.saw(
      "desk",
      [
        { ...seen(2), box: box(0.1) },
        { ...seen(1), box: box(0.5) },
        { size: 20, turn: 0 },
      ],
      1000,
    );
    expect(faces.boxes("desk", 2000)).toEqual([
      { box: box(0.1), you: false },
      { box: box(0.5), you: true },
    ]);
    expect(faces.boxes("desk", 60_000)).toEqual([]);
    expect(faces.boxes("kitchen", 2000)).toEqual([]);
  });

  it("says whether something watches a camera's faces now", () => {
    const faces = knowing();
    expect(faces.watched("desk")).toBe(false);
    const stop = faces.watch("desk", () => {});
    expect(faces.watched("desk")).toBe(true);
    expect(faces.watched("hall")).toBe(false);
    stop();
    expect(faces.watched("desk")).toBe(false);
  });
});

describe("people the user named", () => {
  /** Faces in view knowing the user (person 1) and Anna (person 2). */
  function withAnna(userKnown = true) {
    let time = 0;
    const people = createPeople({
      file: "people.json",
      now: () => new Date(time),
      save: async () => {},
    });
    const lesson = people.lesson("Anna");
    for (let i = 0; i < 5; i++) {
      lesson.see(faceOf(2));
      time += 600;
    }
    lesson.keep();
    const samples = userKnown
      ? [0, 1, 2].map((i) => ({ embedding: faceOf(1), at: new Date(i).toISOString() }))
      : [];
    return createFacesInView(
      createYourFace({ file: "face.json", samples, save: async () => {} }),
      people,
    );
  }

  it("names them, beside the user and others", () => {
    const faces = withAnna();
    faces.saw("hall", [seen(2)], 0);
    expect(faces.describe("hall", 0)).toBe("Varys recognizes Anna's face (100% sure).");
    expect(faces.brief("hall", 0)).toBe("Anna");
    faces.saw("hall", [seen(1, { turn: 0.6 }), seen(2), seen(3)], 0);
    expect(faces.describe("hall", 0)).toBe(
      "Varys recognizes Anna's face (100% sure) and the user's face, turned away from the camera, with 1 other person.",
    );
    expect(faces.brief("hall", 0)).toBe("you, turned away, Anna, 1 other face");
    expect(faces.named("hall", 0)).toEqual([{ name: "Anna", score: 1, learnedAt: 2400 }]);
    expect(faces.named("hall", 60_000)).toEqual([]);
    // Anna at the screen isn't the user looking at it.
    faces.saw("desk", [seen(2)], 0);
    expect(faces.watching("desk", 0)).toBe("away");
    expect(faces.isYou(faceOf(2))).toBe(false);
    expect(faces.isYou(faceOf(1))).toBe(true);
  });

  it("names them before it knows the user's face, and doesn't take theirs for the user's", () => {
    const faces = withAnna(false);
    faces.saw("hall", [seen(2), seen(3)], 0);
    expect(faces.describe("hall", 0)).toBe(
      "Varys recognizes Anna's face (100% sure), with 1 other person.",
    );
    expect(faces.brief("hall", 0)).toBe("2 faces (Anna), learning yours (0 of 3)");
    faces.saw("desk", [seen(2)], 0);
    expect(faces.userSpoke("desk", 0, 1000)).toBe(
      "didn't learn your face: the face in view is Anna's",
    );
  });
});
