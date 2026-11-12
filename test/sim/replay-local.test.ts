import { basename } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeReport, describeTape, loadTape, type Replayed, replay } from "./replay.js";

// Your own tapes, played again to see how Varys does with them now. `npm run replay` names
// them (scripts/replay.mjs); without it there is nothing here to play. Tapes stay on the
// computer that recorded them and never come into the repo.

const files = JSON.parse(process.env.VARYS_REPLAY ?? "[]") as string[];

describe("your tapes", () => {
  let played: Replayed | undefined;

  afterEach(async () => {
    await played?.sim.stop();
    played = undefined;
  });

  if (files.length === 0) it.skip("plays your tapes: run `npm run replay`", () => {});

  for (const file of files) {
    it(
      basename(file),
      async () => {
        const tape = await loadTape(file);
        played = await replay(tape);
        const { report } = played;
        const lines = [
          `${file}${tape.skipped.length === 0 ? "" : ` (${tape.skipped.length} lines unread)`}`,
          "On the tape:",
          ...describeTape(tape),
          "Played again now:",
          ...describeReport(report).map((line) => `  ${line}`),
        ];
        console.log(`${lines.join("\n")}\n`);
        const why = lines.join("\n");

        expect.soft(report.leaks, why).toEqual([]);
        expect.soft(report.askedTheUser, why).toBe(0);
        expect.soft(report.splits, why).toEqual([]);
        expect.soft(report.cancelled, why).toEqual([]);
        expect.soft(report.stoppedUnasked, why).toBe(0);
        expect.soft(report.overUser, why).toBe(0);
        expect.soft(report.slowestMs ?? 0, why).toBeLessThan(3000);
      },
      30 * 60_000,
    );
  }
});
