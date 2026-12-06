import { describe, expect, it } from "vitest";
import {
  createStreamReader,
  encodeBinaryMessage,
  encodeLine,
  MAX_LINE_BYTES,
} from "../../src/sensors/adapter-stream.js";

function reader() {
  const read: unknown[] = [];
  const problems: string[] = [];
  const stream = createStreamReader({
    json: (message) => read.push(message),
    binary: (bytes) => read.push([...bytes]),
    problem: (reason) => problems.push(reason),
  });
  return { stream, read, problems };
}

describe("the device protocol over a program's output", () => {
  it("reads lines and binary messages however the bytes are split", () => {
    const { stream, read, problems } = reader();
    const all = Buffer.concat([
      encodeLine({ type: "hello", protocol: 1 }),
      encodeBinaryMessage(new Uint8Array([1, 0xff, 0xd8, 0x0a, 0xff])),
      encodeLine({ type: "event", name: "doorbell_pressed" }),
    ]);
    for (const byte of all) stream.push(Buffer.from([byte]));
    expect(read).toEqual([
      { type: "hello", protocol: 1 },
      [1, 0xff, 0xd8, 0x0a, 0xff],
      { type: "event", name: "doorbell_pressed" },
    ]);
    expect(problems).toEqual([]);
  });

  it("says what it can't read and goes on with the next line", () => {
    const { stream, read, problems } = reader();
    stream.push(Buffer.from("hello there\n"));
    stream.push(Buffer.from(`${"x".repeat(MAX_LINE_BYTES + 10)}\n`));
    stream.push(Buffer.from('\n{"type":"status"}\r\n'));
    expect(read).toEqual([{ type: "status" }]);
    expect(problems).toEqual(["wrote a line that isn't JSON", "wrote a line over 64 KB"]);
  });

  it("refuses a binary message of a size it doesn't take", () => {
    const { stream, problems } = reader();
    stream.push(encodeLine({ type: "binary", bytes: 0 }));
    stream.push(encodeLine({ type: "binary", bytes: 1e12 }));
    expect(problems).toHaveLength(2);
  });
});
