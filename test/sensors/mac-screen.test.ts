import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createMacHands, parseElements } from "../../src/sensors/mac-screen.js";

/** A stand-in for the Swift helper: answers each request line with `reply`. */
function fakeHelper(
  reply: (request: Record<string, unknown>) => Record<string, unknown> | undefined,
) {
  const requests: Record<string, unknown>[] = [];
  let starts = 0;
  let current: (EventEmitter & { stdin: PassThrough; stdout: PassThrough }) | undefined;
  const start = async (): Promise<ChildProcess> => {
    starts += 1;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      exitCode: null,
      signalCode: null,
      kill: () => true,
    });
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk
        .toString()
        .split("\n")
        .filter((each) => each !== "")) {
        const request = JSON.parse(line) as Record<string, unknown>;
        requests.push(request);
        const answer = reply(request);
        if (answer !== undefined)
          stdout.write(`${JSON.stringify({ id: request.id, ...answer })}\n`);
      }
    });
    current = child;
    return child as unknown as ChildProcess;
  };
  return {
    start,
    requests,
    starts: () => starts,
    exit: () => current?.emit("exit", 1),
    stdinError: (error: Error) => current?.stdin.emit("error", error),
  };
}

describe("parseElements", () => {
  it("keeps what the helper said in the expected shape and skips the rest", () => {
    expect(
      parseElements([
        { role: "AXButton", name: "Send", x: 1, y: 2, w: 3, h: 4 },
        { role: "AXTextField", value: "hi", focused: true, disabled: false },
        { name: "no role" },
        "junk",
      ]),
    ).toEqual([
      { role: "AXButton", name: "Send" },
      { role: "AXTextField", value: "hi", focused: true },
    ]);
    expect(parseElements(undefined)).toEqual([]);
  });

  it("hides a key or password a field shows", () => {
    // Put together, so the repository's secret scan doesn't take it for a real one.
    expect(
      parseElements([{ role: "AXTextField", name: "Token", value: `token=${"abc123"}def456` }]),
    ).toEqual([{ role: "AXTextField", name: "Token", value: "token=[secret hidden]" }]);
  });
});

describe("createMacHands", () => {
  it("asks the helper and reads its answers", async () => {
    const helper = fakeHelper((request) =>
      request.do === "elements"
        ? {
            ok: true,
            app: "Safari",
            window: "News",
            elements: [{ role: "AXLink", name: "Top story" }],
            more: true,
          }
        : { ok: true, how: "pressed" },
    );
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    expect(await screen.elements?.(50)).toEqual({
      app: "Safari",
      window: "News",
      elements: [{ role: "AXLink", name: "Top story" }],
      more: true,
    });
    expect(await screen.press?.(1)).toBe("pressed");
    await screen.scroll(0, -1.5);
    await screen.keys("l", ["cmd"], 2);
    await screen.keys("d", ["super", "shift"], 1);
    expect(helper.requests.map(({ id: _, ...rest }) => rest)).toEqual([
      { do: "elements", max: 50 },
      { do: "press", index: 1 },
      { do: "scroll", dx: 0, dy: -1.5 },
      { do: "keys", key: "l", mods: ["cmd"], repeat: 2 },
      // The Windows key of a PC keyboard is the Mac's Command key.
      { do: "keys", key: "d", mods: ["cmd", "shift"], repeat: 1 },
    ]);
    // One helper for every move.
    expect(helper.starts()).toBe(1);
    screen.close();
  });

  it("says when macOS hasn't allowed Accessibility", async () => {
    const helper = fakeHelper(() => ({ ok: false, error: "untrusted" }));
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    await expect(screen.type("hello")).rejects.toMatchObject({ code: "untrusted" });
  });

  it("passes the helper's own failure on as a sentence", async () => {
    const helper = fakeHelper(() => ({ ok: false, error: "no such element" }));
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    await expect(screen.press?.(9)).rejects.toThrow("No such element.");
  });

  it("opens an app that isn't running, and says when there is no such app", async () => {
    const helper = fakeHelper(() => ({ ok: false, error: "not running" }));
    const opened: string[][] = [];
    const screen = createMacHands({
      binDir: "/nowhere",
      start: helper.start,
      open: async (args) => {
        opened.push([...args]);
        if (args.includes("Nope")) throw new Error("Unable to find application named 'Nope'");
      },
    });
    expect(await screen.activate("Notes")).toBeUndefined();
    await screen.open("Notes", "app");
    await screen.open("https://example.com", "other");
    await expect(screen.open("Nope", "app")).rejects.toThrow("There is no app called Nope.");
    expect(opened).toEqual([["-a", "Notes"], ["https://example.com"], ["-a", "Nope"]]);
  });

  it("aims at an app behind the user's window, and opens apps there without bringing them forward", async () => {
    const helper = fakeHelper((request) =>
      request.app === "Nope"
        ? { ok: false, error: "not running" }
        : { ok: true, app: "Notes", pid: 42 },
    );
    const opened: string[][] = [];
    const screen = createMacHands({
      binDir: "/nowhere",
      start: helper.start,
      open: async (args) => {
        opened.push([...args]);
      },
    });
    expect(await screen.aim?.("notes")).toBe("Notes");
    // Each move names the app, so a helper started again mid-run still acts in it.
    await screen.keys("space", [], 1);
    expect(await screen.aim?.("Nope")).toBeUndefined();
    await screen.keys("space", [], 1);
    await screen.aim?.("notes");
    await screen.aim?.();
    await screen.keys("space", [], 1);
    expect(helper.requests.map(({ id: _, ...request }) => request)).toEqual([
      { do: "aim", app: "notes" },
      { do: "keys", key: "space", mods: [], repeat: 1, pid: 42 },
      { do: "aim", app: "Nope" },
      { do: "keys", key: "space", mods: [], repeat: 1 },
      { do: "aim", app: "notes" },
      { do: "keys", key: "space", mods: [], repeat: 1 },
    ]);
    await screen.open("Notes", "app", true);
    await screen.open("https://example.com", "other", true);
    expect(opened).toEqual([
      ["-g", "-a", "Notes"],
      ["-g", "https://example.com"],
    ]);
    screen.close();
  });

  it("says why an app couldn't be found, rather than starting it again", async () => {
    const helper = fakeHelper(() => ({ ok: false, error: "the app didn't answer" }));
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    await expect(screen.aim?.("Notes")).rejects.toThrow("The app didn't answer.");
  });

  it("starts the helper again after it stops", async () => {
    const helper = fakeHelper(() => ({ ok: true, app: "Finder" }));
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    expect(await screen.front()).toEqual({ app: "Finder" });
    helper.exit();
    expect(await screen.front()).toEqual({ app: "Finder" });
    expect(helper.starts()).toBe(2);
  });

  it("keeps running when the helper stops taking requests", async () => {
    const helper = fakeHelper(() => undefined);
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    const moving = screen.keys("space", [], 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A write to a helper that stopped fails with EPIPE; unheard, it would stop Varys.
    helper.stdinError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    helper.exit();
    await expect(moving).rejects.toThrow("The screen helper stopped; try again.");
  });

  it("says what to do next when the helper gives no reason", async () => {
    const helper = fakeHelper(() => ({ ok: false }));
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    await expect(screen.type("a")).rejects.toThrow("tell the user, or do it another way");
  });

  it("fails a move the helper never answers when it stops", async () => {
    const helper = fakeHelper(() => undefined);
    const screen = createMacHands({ binDir: "/nowhere", start: helper.start });
    const moving = screen.keys("space", [], 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    helper.exit();
    await expect(moving).rejects.toThrow("The screen helper stopped; try again.");
  });
});
