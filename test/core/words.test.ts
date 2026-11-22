import { describe, expect, it } from "vitest";
import { deviceInSentence, listed } from "../../src/core/words.js";

describe("listed", () => {
  it("joins names the way a sentence does", () => {
    expect(listed([])).toBe("");
    expect(listed(["Codex"])).toBe("Codex");
    expect(listed(["Codex", "Cursor"])).toBe("Codex and Cursor");
    expect(listed(["voice", "name", "permissions"], "or")).toBe("voice, name or permissions");
  });
});

describe("deviceInSentence", () => {
  it("writes the computer's own device in lower case, and other names as they are", () => {
    expect(deviceInSentence("This computer")).toBe("this computer");
    expect(deviceInSentence("This Mac")).toBe("this Mac");
    expect(deviceInSentence("Kitchen speaker")).toBe("Kitchen speaker");
    expect(deviceInSentence("Thistle's phone")).toBe("Thistle's phone");
  });
});
