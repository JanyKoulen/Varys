import { describe, expect, it } from "vitest";
import { objectNames, objectWords } from "../../src/core/objects.js";

describe("objectNames", () => {
  it("lists COCO's kinds besides people, each a valid event name part", () => {
    expect(objectNames).toHaveLength(79);
    expect(new Set(objectNames).size).toBe(objectNames.length);
    expect(objectNames).not.toContain("person");
    for (const name of objectNames) expect(name).toMatch(/^[a-z][a-z_]*$/);
  });
});

describe("objectWords", () => {
  it("says one thing with the right article and several with a plural", () => {
    expect(objectWords("cat")).toBe("a cat");
    expect(objectWords("umbrella")).toBe("an umbrella");
    expect(objectWords("cell_phone")).toBe("a cell phone");
    expect(objectWords("tv")).toBe("a TV");
    expect(objectWords("mouse")).toBe("a computer mouse");
    expect(objectWords("cup", 2)).toBe("2 cups");
    expect(objectWords("wine_glass", 3)).toBe("3 wine glasses");
    expect(objectWords("knife", 2)).toBe("2 knives");
    expect(objectWords("mouse", 2)).toBe("2 computer mice");
    expect(objectWords("sheep", 4)).toBe("4 sheep");
    expect(objectWords("couch", 2)).toBe("2 couches");
  });
});
