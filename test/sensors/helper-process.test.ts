import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createPcm16Reader,
  createRestarts,
  eachLine,
  pcm16Bytes,
} from "../../src/sensors/helper-process.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("eachLine", () => {
  it("hands on whole lines, trimmed, skipping empty ones and joining split characters", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    eachLine(stream, (line) => lines.push(line));
    const word = Buffer.from("Mikrofon för vardagsrum\r\n");
    // "ö" is two bytes in UTF-8: split them between two reads.
    const at = word.indexOf(0xc3) + 1;
    stream.write(word.subarray(0, at));
    stream.write(word.subarray(at));
    stream.write("  ready  \n\n   \nlevel 9600");
    await settle();
    expect(lines).toEqual(["Mikrofon för vardagsrum", "ready"]);
    // The last line, without an ending, once the stream ends.
    stream.end();
    await settle();
    expect(lines).toEqual(["Mikrofon för vardagsrum", "ready", "level 9600"]);
  });

  it("does nothing without a stream", () => {
    expect(() => eachLine(null, () => {})).not.toThrow();
  });
});

describe("createPcm16Reader", () => {
  it("reads one channel, keeping a sample split between reads", () => {
    const read = createPcm16Reader(1);
    expect(read(Buffer.from([0x01]))).toBeUndefined();
    expect(read(Buffer.from([0x00, 0xff, 0xff, 0x02]))?.map((part) => Array.from(part))).toEqual([
      [1, -1],
    ]);
    expect(read(Buffer.from([0x00]))?.map((part) => Array.from(part))).toEqual([[2]]);
  });

  it("splits frames of two channels into one run of samples each", () => {
    const read = createPcm16Reader(2);
    const frames = Buffer.alloc(12);
    for (const [index, value] of [1, -1, 2, -2, 300, -300].entries()) {
      frames.writeInt16LE(value, index * 2);
    }
    expect(read(frames.subarray(0, 5))?.map((part) => Array.from(part))).toEqual([[1], [-1]]);
    expect(read(frames.subarray(5))?.map((part) => Array.from(part))).toEqual([
      [2, 300],
      [-2, -300],
    ]);
  });

  it("reads back what pcm16Bytes wrote", () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    const [back] = createPcm16Reader(1)(pcm16Bytes(samples.subarray(1))) ?? [];
    expect(Array.from(back ?? [])).toEqual([1, -1, 32767, -32768]);
  });
});

describe("createRestarts", () => {
  it("tries again five times in a row, then gives up", () => {
    const restarts = createRestarts(() => 0);
    expect(restarts.afterStop).toBe(false);
    const tries = Array.from({ length: 6 }, () => restarts.tryAgain(0));
    expect(tries).toEqual([true, true, true, true, true, false]);
    expect(restarts.afterStop).toBe(true);
  });

  it("starts the count over after a run that worked for a minute, or an expected stop", () => {
    let time = 0;
    const restarts = createRestarts(() => time);
    for (let i = 0; i < 5; i++) restarts.tryAgain(time);
    time = 61_000;
    expect(restarts.tryAgain(0)).toBe(true);
    for (let i = 0; i < 4; i++) restarts.tryAgain(time);
    expect(restarts.tryAgain(time, true)).toBe(true);
  });
});
