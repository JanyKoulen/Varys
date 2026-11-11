import { describe, expect, it } from "vitest";
import { parseTape, tapeEnd, tapeLine, tapeVersion } from "../../src/recording/tape.js";

const header = tapeLine({ t: 0, kind: "tape", v: tapeVersion, at: "2026-11-11T13:00:00.000Z" });

describe("parseTape", () => {
  it("reads the header and puts what follows in time order, as lines are written late", () => {
    const tape = parseTape(
      [
        header,
        tapeLine({ t: 1200, kind: "wake", device: "mac" }),
        // A stretch of speech is written when it ends, after what happened meanwhile.
        tapeLine({ t: 500, kind: "speech", device: "mac", ms: 700, db: -18 }),
        tapeLine({ t: 1200, kind: "voice", score: 0.7 }),
      ].join("\n"),
    );

    expect(tape.start.at).toBe("2026-11-11T13:00:00.000Z");
    expect(tape.entries.map((entry) => entry.kind)).toEqual(["speech", "wake", "voice"]);
    expect(tapeEnd(tape)).toBe(1200);
  });

  it("skips a line it can't read, such as the last one cut short when Varys stopped", () => {
    const tape = parseTape(
      [
        header,
        tapeLine({ t: 10, kind: "transcribed", ms: 900, text: "check the build" }),
        '{"t":20,"kind":"routed","wor',
        '{"t":30,"kind":"nonsense"}',
        "",
      ].join("\n"),
    );

    expect(tape.entries).toHaveLength(1);
    expect(tape.skipped).toEqual([3, 4]);
  });

  it("refuses a file that isn't a tape, or one from a newer Varys", () => {
    expect(() => parseTape("")).toThrow(/empty/);
    expect(() => parseTape(tapeLine({ t: 5, kind: "wake", device: "mac" }))).toThrow(/header/);
    expect(() =>
      parseTape(tapeLine({ t: 0, kind: "tape", v: tapeVersion + 1, at: "2026-11-11" })),
    ).toThrow(/version/);
  });
});
