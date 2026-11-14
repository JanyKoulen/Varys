import { describe, expect, it } from "vitest";
import { clockTime } from "../../src/core/clock.js";

describe("clockTime", () => {
  it("writes the time of day the same way from a date, milliseconds or a timestamp", () => {
    const at = new Date(2026, 0, 1, 7, 5);
    expect(clockTime(at)).toBe("07:05");
    expect(clockTime(at.getTime())).toBe("07:05");
    expect(clockTime(at.toISOString())).toBe("07:05");
    expect(clockTime(new Date(2026, 0, 1, 23, 59))).toBe("23:59");
  });
});
