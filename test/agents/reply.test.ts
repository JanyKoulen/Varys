import { describe, expect, it } from "vitest";
import { createSpokenFieldReader } from "../../src/agents/reply.js";

/** Feeds the JSON in pieces of `size` characters and joins what the reader gives back. */
function readInPieces(json: string, size: number): string[] {
  const read = createSpokenFieldReader();
  const out: string[] = [];
  for (let at = 0; at < json.length; at += size) out.push(read(json.slice(at, at + size)));
  return out;
}

describe("createSpokenFieldReader", () => {
  it("gives the spoken text as it is written, whatever the pieces", () => {
    const spoken = 'She said "yes" \\ then left.\nNext line, 50% off — café ✓ 😀';
    const json = JSON.stringify({ ok: true, spoken });
    for (const size of [1, 2, 3, 7, json.length]) {
      expect(readInPieces(json, size).join("")).toBe(spoken);
    }
  });

  it("decodes \\u escapes, also when cut in half", () => {
    const json = '{"ok":true,"spoken":"caf\\u00e9 \\ud83d\\ude00"}';
    for (const size of [1, 4, 9]) {
      expect(readInPieces(json, size).join("")).toBe("café 😀");
    }
  });

  it("works when spoken comes first, and ignores what follows it", () => {
    const pieces = readInPieces('{"spoken": "Done.", "ok": true}', 4);
    expect(pieces.join("")).toBe("Done.");
  });

  it("gives nothing until the spoken field starts", () => {
    const read = createSpokenFieldReader();
    expect(read('{"ok":fal')).toBe("");
    expect(read('se,"spok')).toBe("");
    expect(read('en":"Hi')).toBe("Hi");
  });
});
