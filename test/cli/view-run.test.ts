import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { launchScript, runView } from "../../src/cli/view/terminal.js";
import { type ControlClient, NotRunningError } from "../../src/control/control-client.js";
import type { PlacesResponse } from "../../src/control/control-protocol.js";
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

function view(io: ReturnType<typeof terminal>, more: Partial<Parameters<typeof runView>[0]> = {}) {
  return runView({
    client,
    stdin: io.stdin,
    stdout: io.stdout,
    env: {},
    paths: {
      home: "/tmp/varys-view",
      routines: "/tmp/varys-view/routines",
      agent: "/tmp/varys-view/agent",
      config: "/tmp/varys-view/config.json",
    },
    startVarys: () => {
      throw new Error("not in this test");
    },
    // A short start-up logo, so a test waits less for what is drawn after it.
    bootMs: 50,
    ...more,
  });
}

const restored = "\x1b[?25h\x1b[?1049l";
const ctrlC = "\x03";
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("running the terminal view", () => {
  it("quits on Ctrl+C, gives the terminal back, and draws nothing after", async () => {
    const io = terminal();
    const done = view(io);
    await settle();
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    await settle();
    expect(io.written.at(-1)).toBe(restored);
  });

  it("quits on a second esc or q, not on the first", async () => {
    const io = terminal();
    let ended = false;
    const done = view(io).then((code) => {
      ended = true;
      return code;
    });
    await settle();
    io.stdin.write("\x1b");
    await vi.waitFor(() => expect(io.written.join("")).toContain("esc again to quit"), {
      timeout: 3000,
    });
    // Another key in between starts over: a script's stray keys must not add up to a quit.
    io.stdin.write("j");
    io.stdin.write("q");
    await vi.waitFor(() => expect(io.written.join("")).toContain("q again to quit"), {
      timeout: 3000,
    });
    expect(ended).toBe(false);
    io.stdin.write("q");
    expect(await done).toBe(0);
  });

  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGINT", 130],
  ] as const) {
    it(`quits on ${signal} as on Ctrl+C, and leaves no listener behind`, async () => {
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

  it("draws an agent's words without the terminal codes in them", async () => {
    // A note that would set the clipboard and clear the screen, were it passed on.
    const note = "Done \u001b]52;c;cm0gLXJmIH4=\u0007\u001b[2J now.";
    const [first, ...others] = viewState.sessions;
    if (first === undefined) throw new Error("the fixture has sessions");
    const state = { ...viewState, sessions: [{ ...first, note }, ...others] };
    const io = terminal();
    const done = view(io, {
      client: {
        async watch(onState, signal) {
          onState(state);
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        },
      } as Partial<ControlClient> as ControlClient,
    });
    await vi.waitFor(() => expect(io.written.join("")).toContain("Done now."), { timeout: 3000 });
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    const drawn = io.written.join("");
    expect(drawn).not.toContain("\u001b]52");
    expect(drawn).not.toContain("\u0007");
    expect(drawn).not.toContain("\u001b[2J");
  });

  it("draws the notice a key gives, once the start-up logo is done", async () => {
    const io = terminal();
    const done = view(io, {
      client: { ...client, places: async () => [place(["Phone"], "Phone")] },
    });
    io.stdin.write("c");
    await vi.waitFor(() => expect(io.written.join("")).toContain("Phone is the only camera"), {
      timeout: 3000,
    });
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
  });
});

/** A place with these cameras, `using` one of them. */
function place(cameras: string[], using?: string): PlacesResponse["places"][number] {
  const devices = cameras.map((name) => ({ id: name.toLowerCase(), name }));
  const used = devices.find((device) => device.name === using);
  return {
    id: "home",
    name: "desk",
    chosen: {},
    using: used === undefined ? {} : { camera: used },
    options: { microphone: devices, camera: devices, speaker: devices },
  };
}

/** Varys, running, recording what the view asks it to change. */
function changingClient(places: PlacesResponse["places"]) {
  const used: unknown[] = [];
  const asked = { places: 0 };
  const recorded = {
    ...client,
    places: async () => {
      asked.places += 1;
      return places;
    },
    async use(request) {
      used.push(request);
      return { place: request.place ?? "home", ready: true };
    },
  } as Partial<ControlClient> as ControlClient;
  return { client: recorded, used, asked };
}

describe("keys in the running view", () => {
  it("moves the camera on with c, round to the first", async () => {
    const io = terminal();
    const { client: varys, used } = changingClient([place(["Phone", "Laptop"], "Laptop")]);
    const done = view(io, { client: varys });
    io.stdin.write("c");
    await vi.waitFor(() =>
      expect(used).toEqual([{ role: "camera", device: "phone", place: "home" }]),
    );
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
  });

  it("changes the picked role's device in the devices panel, through automatic", async () => {
    const io = terminal();
    const { client: varys, used, asked } = changingClient([place(["Phone", "Laptop"])]);
    const done = view(io, { client: varys });
    io.stdin.write("d");
    // The panel shows once the place's devices are in.
    await vi.waitFor(() => expect(asked.places).toBe(1));
    await new Promise((resolve) => setImmediate(resolve));
    // Down to the camera, on from automatic to the first one, then the other way round to the last.
    io.stdin.write("j");
    io.stdin.write("l");
    await vi.waitFor(() => expect(used).toHaveLength(1));
    io.stdin.write("h");
    await vi.waitFor(() => expect(used).toHaveLength(2));
    expect(used).toEqual([
      { role: "camera", place: "home", device: "phone" },
      { role: "camera", place: "home", device: "laptop" },
    ]);
    // q closes the panel, and Ctrl+C the view.
    io.stdin.write("q");
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
  });

  it("asks Varys for a pairing code with p", async () => {
    const io = terminal();
    let paired = 0;
    const varys = {
      ...client,
      async pair() {
        paired += 1;
        return { links: ["https://10.0.0.2:8443/#pair=abc"], expiresAt: Date.now() + 60_000 };
      },
    } as ControlClient;
    const done = view(io, { client: varys });
    io.stdin.write("p");
    await vi.waitFor(() => expect(paired).toBe(1));
    // q closes the code, and Ctrl+C the view.
    io.stdin.write("q");
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
  });
});

describe("a Varys started from the view", () => {
  /** A `varys start` that ends when sent SIGINT, as the real one does. */
  function fakeVarys() {
    const signals: string[] = [];
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      kill(signal: string) {
        signals.push(signal);
        setImmediate(() => child.emit("exit", 0, signal));
        return true;
      },
    });
    return { child: child as unknown as ChildProcess, signals };
  }

  const notRunning = {
    async watch() {
      throw new NotRunningError();
    },
  } as Partial<ControlClient> as ControlClient;

  it("starts Varys with s when it isn't running, and stops it on quit", async () => {
    const io = terminal();
    const varys = fakeVarys();
    let started = 0;
    const done = view(io, {
      client: notRunning,
      startVarys: () => {
        started += 1;
        return varys.child;
      },
    });
    // s starts it once the view has found Varys not running; a second s starts nothing more.
    await vi.waitFor(() => {
      io.stdin.write("s");
      expect(started).toBe(1);
    });
    io.stdin.write("s");
    expect(started).toBe(1);
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    expect(varys.signals).toEqual(["SIGINT"]);
  });

  it("says so when Varys can't start, and starts it again on s", async () => {
    const io = terminal();
    const failing = fakeVarys();
    const varys = fakeVarys();
    const children = [failing.child, varys.child];
    let started = 0;
    const done = view(io, {
      client: notRunning,
      startVarys: () => children[started++] ?? varys.child,
    });
    await vi.waitFor(() => {
      io.stdin.write("s");
      expect(started).toBe(1);
    });
    // As a spawn does when the program is gone: an error and no exit.
    failing.child.emit("error", Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" }));
    await vi.waitFor(() => expect(io.written.join("")).toContain("spawn node ENOENT"), {
      timeout: 3000,
    });
    io.stdin.write("s");
    expect(started).toBe(2);
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    expect([failing.signals, varys.signals]).toEqual([[], ["SIGINT"]]);
  });

  it("stops a Varys it was handed, e.g. by setup, when it quits", async () => {
    const io = terminal();
    const varys = fakeVarys();
    const done = view(io, { varys: varys.child });
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    expect(varys.signals).toEqual(["SIGINT"]);
  });

  it("asks the Varys it started to stop first, so it shuts down cleanly on Windows too", async () => {
    const io = terminal();
    const varys = fakeVarys();
    const asked: string[] = [];
    const listening = {
      ...client,
      async stop() {
        asked.push("stop");
        setImmediate(() => varys.child.emit("exit", 0, null));
      },
    } as ControlClient;
    const done = view(io, { client: listening, varys: varys.child });
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    expect(asked).toEqual(["stop"]);
    expect(varys.signals).toEqual([]);
  });

  it("falls back to a signal when the Varys it started can't be asked to stop", async () => {
    const io = terminal();
    const varys = fakeVarys();
    const starting = {
      ...client,
      async stop() {
        throw new NotRunningError();
      },
    } as ControlClient;
    const done = view(io, { client: starting, varys: varys.child });
    io.stdin.write(ctrlC);
    expect(await done).toBe(0);
    expect(varys.signals).toEqual(["SIGINT"]);
  });
});

describe("launchScript", () => {
  it("writes the script in a fresh private folder, which it removes when it runs", async () => {
    const first = await launchScript("echo one");
    const second = await launchScript("echo two");
    try {
      expect(dirname(first)).not.toBe(dirname(second));
      if (process.platform !== "win32") {
        expect((await stat(dirname(first))).mode & 0o777).toBe(0o700);
        expect((await stat(first)).mode & 0o777).toBe(0o700);
      }
      expect(await readFile(first, "utf8")).toBe(
        `#!/bin/sh\nrm -rf '${dirname(first)}'\necho one\n`,
      );
    } finally {
      await rm(dirname(first), { recursive: true, force: true });
      await rm(dirname(second), { recursive: true, force: true });
    }
  });
});
