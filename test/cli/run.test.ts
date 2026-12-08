import { Writable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { terminalOutput } from "../../src/cli/run.js";

/** A pipe whose reader has gone, as `head` goes once it has its lines. */
function closedPipe(): Writable & { lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    },
  });
  return Object.assign(stream, { lines });
}

describe("terminalOutput", () => {
  it("writes each line to its stream", () => {
    const out = closedPipe();
    const err = closedPipe();
    const output = terminalOutput(out, err);
    output.out("one");
    output.err("two");
    expect([out.lines, err.lines]).toEqual([["one\n"], ["two\n"]]);
  });

  it("goes on quietly once whatever reads the output has gone", async () => {
    const out = closedPipe();
    const err = closedPipe();
    const output = terminalOutput(out, err);
    output.out("one");
    output.out("two");
    output.err("three");
    // Without a listener, the stream's error would surface here as an uncaught exception.
    await nextTurn();
    expect(out.destroyed && err.destroyed).toBe(true);
  });
});
