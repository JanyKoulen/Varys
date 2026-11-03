import { describe, expect, it } from "vitest";
import { createFacesInView } from "../../src/cli/faces-in-view.js";
import type { SeenFace } from "../../src/core/index.js";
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
