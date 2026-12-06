import { describe, expect, it } from "vitest";
import { computerScreenHands } from "../../src/sensors/screen-hands.js";

describe("computerScreenHands", () => {
  it("says what to do next on a computer it can't act on", async () => {
    const hands = computerScreenHands({ binDir: "/nowhere", platform: "win32" });
    expect(await hands.front()).toEqual({});
    await expect(hands.keys("a", [], 1)).rejects.toMatchObject({ code: "unsupported" });
    await expect(hands.type("a")).rejects.toThrow("tell the user, or do it another way");
  });
});
