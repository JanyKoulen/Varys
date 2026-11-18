import { describe, expect, it } from "vitest";
import { listed } from "../../src/core/words.js";

describe("listed", () => {
  it("joins names the way a sentence does", () => {
    expect(listed([])).toBe("");
    expect(listed(["Codex"])).toBe("Codex");
    expect(listed(["Codex", "Cursor"])).toBe("Codex and Cursor");
    expect(listed(["voice", "name", "permissions"], "or")).toBe("voice, name or permissions");
  });
});
