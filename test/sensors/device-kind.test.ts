import { describe, expect, it } from "vitest";
import { deviceName } from "../../src/sensors/device-kind.js";

describe("a device's name in its entry", () => {
  it("is trimmed, and short enough to say", () => {
    expect(deviceName.parse("  Front door ")).toBe("Front door");
    expect(deviceName.safeParse("").success).toBe(false);
    expect(deviceName.safeParse("x".repeat(41)).success).toBe(false);
  });

  it("can't hold control characters, as a paired device's name can't", () => {
    expect(deviceName.safeParse("Front\u001b[2Jdoor").success).toBe(false);
    expect(deviceName.safeParse("Front\ndoor").success).toBe(false);
    expect(deviceName.parse("Küche 👨‍🍳")).toBe("Küche 👨‍🍳");
  });
});
