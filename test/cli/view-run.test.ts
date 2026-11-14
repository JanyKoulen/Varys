import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { runView } from "../../src/cli/view/terminal.js";
import type { ControlClient } from "../../src/control/control-client.js";
import { viewState } from "./view-fixture.js";

/** A terminal for the view: keys typed into stdin, everything drawn kept in `written`. */
function terminal() {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
  }) as unknown as NodeJS.ReadStream;
  const written: string[] = [];
  const stdout = Object.assign(new PassThrough(), {
    columns: 80,
    rows: 24,
    getColorDepth: () => 1,
  }) as unknown as NodeJS.WriteStream;
  stdout.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
  return { stdin, stdout, written };
}

/** Varys, running: the view follows it until the view hangs up. */
const client = {
  async watch(onState, signal) {
    onState(viewState);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  },
} as Partial<ControlClient> as ControlClient;

function view(io: ReturnType<typeof terminal>) {
  return runView({
    client,
    stdin: io.stdin,
    stdout: io.stdout,
    env: {},
    paths: {
      home: "/tmp/varys-view",
      routines: "/tmp/varys-view/routines",
      agent: "/tmp/varys-view/agent",
    },
    startVarys: () => {
      throw new Error("not in this test");
    },
  });
}

const restored = "\x1b[?25h\x1b[?1049l";
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("running the terminal view", () => {
  it("quits on q, gives the terminal back, and draws nothing after", async () => {
    const io = terminal();
    const done = view(io);
    await settle();
    io.stdin.write("q");
    expect(await done).toBe(0);
    await settle();
    expect(io.written.at(-1)).toBe(restored);
  });

  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGINT", 130],
  ] as const) {
    it(`quits on ${signal} as on q, and leaves no listener behind`, async () => {
      const before = process.listenerCount(signal);
      const io = terminal();
      const done = view(io);
      await settle();
      expect(process.listenerCount(signal)).toBe(before + 1);
      process.emit(signal, signal);
      expect(await done).toBe(code);
      await settle();
      expect(io.written.at(-1)).toBe(restored);
      expect(process.listenerCount(signal)).toBe(before);
    });
  }
});
