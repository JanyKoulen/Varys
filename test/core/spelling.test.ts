import { describe, expect, it } from "vitest";
import { closestName, editDistance } from "../../src/core/spelling.js";

describe("spelling", () => {
  it("counts single-letter changes", () => {
    expect(editDistance("cooldwn", "cooldown")).toBe(1);
    expect(editDistance("strat", "start")).toBe(2);
    expect(editDistance("", "abc")).toBe(3);
  });

  it("finds the name a typo meant, or nothing when none is close", () => {
    const names = ["cooldown", "timeout", "enabled", "on"];
    expect(closestName("cooldwn", names)).toBe("cooldown");
    expect(closestName("Timeot", names)).toBe("timeout");
    expect(closestName("enab", names)).toBe("enabled");
    expect(closestName("nonsense", names)).toBeUndefined();
    expect(closestName("", names)).toBeUndefined();
  });
});
