import { describe, expect, it } from "vitest";
import { findJsonMistake, jsonMistakeWords } from "../../src/core/json-mistake.js";

describe("a mistake in hand-edited JSON", () => {
  it.each([
    [
      '{\n  "castSpeakers": [\n    { "name": "Living room speaker" },\n  ]\n}',
      { line: 3, column: 38, problem: expect.stringMatching(/^a comma before "\]"/) },
    ],
    ['{ "a": 1, }', { line: 1, column: 9, problem: expect.stringMatching(/^a comma before "\}"/) }],
    [
      '{\n  // my speaker\n  "a": 1\n}',
      { line: 2, column: 3, problem: expect.stringMatching(/^a comment/) },
    ],
    ["{ 'a': 1 }", { line: 1, column: 3, problem: expect.stringMatching(/^single quotes/) }],
    ["{ name: 1 }", { line: 1, column: 3, problem: expect.stringMatching(/^the name name /) }],
    [
      '{\n  "a": 1\n  "b": 2\n}',
      { line: 3, column: 3, problem: expect.stringMatching(/is a comma missing between/) },
    ],
    ['{ "a": "TV }', { line: 1, column: 8, problem: "quotes that never close" }],
    ['{ "a": [1, 2 }', { line: 1, column: 14, problem: expect.stringMatching(/"\]" should be/) }],
    ['{ "a": 1', { line: 1, column: 9, problem: expect.stringMatching(/ends too early/) }],
    ['{ "a": TV }', { line: 1, column: 8, problem: expect.stringMatching(/^TV without quotes/) }],
    ['{ "a": 1 } }', { line: 1, column: 12, problem: expect.stringMatching(/after the end/) }],
    ["", { line: 1, column: 1, problem: expect.stringMatching(/ends too early/) }],
  ])("finds it in %j", (text, mistake) => {
    expect(findJsonMistake(text)).toEqual(mistake);
    expect(() => JSON.parse(text)).toThrow();
  });

  it("finds none in valid JSON, whatever it holds", () => {
    const values: unknown[] = [
      {},
      [],
      { castSpeakers: [{ name: "Living room speaker", address: "192.168.1.20" }], macAudio: false },
      { a: [1, -2.5, 3e10, 0, true, false, null, 'é   \\ " / \t'], b: { c: { d: [] } } },
      "text",
      42,
      null,
    ];
    for (const value of values) {
      for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
        expect(findJsonMistake(text)).toBeUndefined();
        expect(findJsonMistake(`\r\n ${text.replace(/\n/g, "\r\n")} \n`)).toBeUndefined();
      }
    }
  });

  it("agrees with JSON.parse on thousands of slightly broken files", () => {
    const base = JSON.stringify(
      {
        castSpeakers: [{ name: "Living room speaker" }, { name: "Kitchen", address: "10.0.0.2" }],
        agent: { maxUnaskedRunsPerHour: 60, custom: [] },
        sounds: { enabled: true, listen: ["doorbell", "smoke alarm"] },
        n: -1.5e-3,
        flag: null,
      },
      null,
      2,
    );
    const pieces = [",", "}", "]", '"', "'", ":", " ", "\n", "/", "a", "1", "\\", "{", "["];
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % below;
    };
    for (let round = 0; round < 3000; round++) {
      let text = base;
      for (let edits = 1 + random(2); edits > 0; edits--) {
        const at = random(text.length);
        text =
          random(2) === 0
            ? text.slice(0, at) + text.slice(at + 1)
            : text.slice(0, at) + (pieces[random(pieces.length)] ?? "") + text.slice(at);
      }
      let valid = true;
      try {
        JSON.parse(text);
      } catch {
        valid = false;
      }
      expect(findJsonMistake(text) === undefined, text).toBe(valid);
    }
  });

  it("says where, what, and shows the line with a mark under the spot", () => {
    const text = '{\n  "castSpeakers": [\n    { "name": "Living room speaker" },\n  ]\n}\n';
    expect(jsonMistakeWords("/home/me/.varys/config.json", text, "Unexpected token ']'")).toBe(
      [
        '/home/me/.varys/config.json is not valid JSON, on line 3, column 38: a comma before "]"; JSON has no comma after the last item, so take it out.',
        '      { "name": "Living room speaker" },',
        "                                       ^",
      ].join("\n"),
    );
  });

  it("keeps a long line short around the mistake", () => {
    const text = `{"a": "${"x".repeat(300)}", "b": 1,}`;
    const [, line, mark] = jsonMistakeWords("config.json", text, "").split("\n");
    expect(line?.length).toBeLessThanOrEqual(102);
    expect(line?.[(mark?.length ?? 0) - 1]).toBe(",");
  });
});
