import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createScreen, type RunBytes, type RunCommand } from "../../src/sensors/screen.js";
import { ScreenError } from "../../src/sensors/screen-control.js";
import { computerScreenHands } from "../../src/sensors/screen-hands.js";
import { buildWindowsHelper, windowsHelperPath } from "../../src/sensors/windows-helper.js";
import {
  createWindowsHands,
  parseFrontApp,
  parseIdle,
  parseWindows,
  windowsModifiers,
  windowsScreenHelper,
} from "../../src/sensors/windows-screen.js";
import { fakeHelper } from "./fake-screen-helper.js";

// A Windows computer with Windows Terminal (500) and Chrome (600) open. Claude Code (900) runs
// in Windows Terminal under PowerShell; another (990) runs as a service, outside every app.
const windowsAnswer = JSON.stringify({
  front: 500,
  apps: [500, 600],
  parents: [
    [4, 0],
    [500, 400],
    [600, 400],
    [700, 500],
    [900, 700],
    [980, 4],
    [990, 980],
  ],
});

const helper = "C:\\Users\\example\\.varys\\bin\\varys-screen.exe";

function windows(answers: Record<string, string>, options: { runBytes?: RunBytes } = {}) {
  const calls: string[][] = [];
  const run: RunCommand = async (command, args) => {
    calls.push([command, ...args]);
    if (command !== helper) throw new Error(`unexpected ${command}`);
    const answer = answers[args[0] ?? ""];
    if (answer === undefined) throw new Error(`${args[0]} failed`);
    return answer;
  };
  const screen = createScreen(run, "win32", {
    windowsHelper: async () => helper,
    now: () => 50_000,
    ...options,
  });
  return { screen, calls };
}

describe("the Windows screen", () => {
  it("reads the helper's answers", () => {
    const table = parseWindows(windowsAnswer);
    expect(table?.front).toBe(500);
    expect([...(table?.apps ?? [])]).toEqual([500, 600]);
    expect(table?.parents.get(900)).toEqual({ ppid: 700 });
    expect(parseWindows("not json")).toBeUndefined();
    expect(parseWindows('{"front":-1,"apps":[],"parents":[]}')).toBeUndefined();
    expect(parseIdle('{"idleMs":1234}')).toBe(1234);
    expect(parseIdle("{}")).toBeUndefined();
    expect(parseFrontApp('{"app":"Google Chrome","window":"Inbox"}')).toBe("Google Chrome");
    expect(parseFrontApp('{"app":"  "}')).toBeUndefined();
    expect(parseFrontApp("")).toBeUndefined();
  });

  it("says whether a chat's app is in front", async () => {
    const { screen, calls } = windows({ windows: windowsAnswer });
    expect(await screen.inFront(900)).toBe(true);
    expect(calls[0]).toEqual([helper, "windows"]);
    // Outside every app: Varys can't tell.
    expect(await screen.inFront(990)).toBeUndefined();
    const chrome = windows({ windows: windowsAnswer.replace('"front":500', '"front":600') });
    expect(await chrome.screen.inFront(900)).toBe(false);
  });

  it("says how long the keyboard and mouse have been still, and names the app in front", async () => {
    const { screen } = windows({
      idle: '{"idleMs":12000}\n',
      front: '{"app":"Google Chrome","window":"Inbox"}\n',
    });
    expect(await screen.idleMs()).toBe(12_000);
    expect(await screen.frontApp()).toBe("Google Chrome");
  });

  it("reads the selection and the clipboard, never a password manager's copy", async () => {
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const focus = (types: string[]) =>
      JSON.stringify({
        app: "Notepad",
        window: "notes.txt - Notepad",
        selection: "the plan for Monday",
        selectionLength: 19,
        clipboard: `token ${token}`,
        clipboardLength: 6 + token.length,
        clipboardChanges: 41,
        clipboardTypes: types,
      });
    const { screen, calls } = windows({ focus: focus([]) });
    const read = await screen.focus();
    expect(calls[0]).toEqual([helper, "focus", "4000"]);
    expect(read).toMatchObject({
      app: "Notepad",
      window: "notes.txt - Notepad",
      selection: "the plan for Monday",
      clipboardChanges: 41,
    });
    expect(read?.clipboard).toMatch(/^token /);
    expect(read?.clipboard).not.toContain(token);

    for (const type of [
      "ExcludeClipboardContentFromMonitorProcessing",
      "Clipboard Viewer Ignore",
    ]) {
      const hidden = await windows({ focus: focus([type]) }).screen.focus();
      expect(hidden?.clipboard).toBeUndefined();
      expect(hidden?.selection).toBe("the plan for Monday");
    }
  });

  it("takes a picture through the helper", async () => {
    const asked: string[][] = [];
    const runBytes: RunBytes = async (command, args) => {
      asked.push([command, ...args]);
      return new TextEncoder().encode("jpeg");
    };
    const { screen } = windows({}, { runBytes });
    expect(Buffer.from((await screen.capture()) ?? []).toString()).toBe("jpeg");
    expect(asked).toEqual([[helper, "capture", "1600", "60"]]);
  });

  it("can't tell anything without its helper or when the helper fails", async () => {
    const without = createScreen(
      async () => {
        throw new Error("never asked");
      },
      "win32",
      { windowsHelper: async () => undefined },
    );
    expect(await without.inFront(900)).toBeUndefined();
    expect(await without.idleMs()).toBeUndefined();
    expect(await without.focus()).toBeUndefined();
    expect(await without.frontApp()).toBeUndefined();
    expect(await without.capture()).toBeUndefined();

    const failing = windows({});
    expect(await failing.screen.inFront(900)).toBeUndefined();
    expect(await failing.screen.idleMs()).toBeUndefined();
    expect(await failing.screen.focus()).toBeUndefined();
  });
});

// A stand-in compiler written as a shell script, and the real one found where it is missing:
// on Windows, windows-helpers.test.ts builds with the real one instead.
describe.skipIf(process.platform === "win32")("building a Windows helper", () => {
  it("compiles its source once, with the libraries it uses from the .NET Framework folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "varys-csc-"));
    try {
      // Writes what it was asked into a file, and the program where /out: says.
      const compiler = join(dir, "csc.exe");
      await writeFile(
        compiler,
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nfor a; do case "$a" in /out:*) : > "\${a#/out:}";; esac; done\n`,
      );
      await chmod(compiler, 0o755);
      const binDir = join(dir, "bin");
      const lines: string[] = [];
      const built = await buildWindowsHelper(
        windowsScreenHelper,
        binDir,
        (line) => lines.push(line),
        compiler,
      );
      const path = await windowsHelperPath(binDir, "windows-screen.cs", "varys-screen");
      expect(built).toEqual({ ok: true, path });
      expect(path).toMatch(/varys-screen-[0-9a-f]{12}\.exe$/);
      const args = (await readFile(join(dir, "args"), "utf8")).split("\n");
      expect(args).toContain(`/reference:${join(dir, "WPF\\UIAutomationClient.dll")}`);
      expect(args.at(-2)).toMatch(/native[/\\]windows-screen\.cs$/);
      expect(lines).toEqual(["building the Windows screen helper (once, a few seconds)…"]);

      // Built already: nothing to do.
      await rm(join(dir, "args"));
      expect(await buildWindowsHelper(windowsScreenHelper, binDir, () => {}, compiler)).toEqual(
        built,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops a build under way, and leaves nothing half built", async () => {
    const dir = await mkdtemp(join(tmpdir(), "varys-csc-"));
    try {
      // Starts writing the program, then takes far longer than the stop allows.
      const compiler = join(dir, "csc.exe");
      await writeFile(
        compiler,
        `#!/bin/sh\nfor a; do case "$a" in /out:*) : > "\${a#/out:}";; esac; done\nexec sleep 30\n`,
      );
      await chmod(compiler, 0o755);
      const binDir = join(dir, "bin");
      const stopping = new AbortController();
      const building = buildWindowsHelper(
        windowsScreenHelper,
        binDir,
        () => {},
        compiler,
        stopping.signal,
      );
      await vi.waitFor(async () => expect(await readdir(binDir)).toHaveLength(1));
      const began = Date.now();
      stopping.abort();
      expect(await building).toMatchObject({ ok: false });
      expect(Date.now() - began).toBeLessThan(5000);
      expect(await readdir(binDir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("says why without the compiler", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "varys-bin-"));
    try {
      const built = await buildWindowsHelper(windowsScreenHelper, binDir, () => {}, undefined);
      expect(built).toEqual({
        ok: false,
        reason: "the C# compiler that comes with .NET Framework 4 is missing",
      });
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });
});

describe("Windows' hands", () => {
  it("asks the helper and reads its answers", async () => {
    const helper = fakeHelper((request) => {
      if (request.do === "elements") {
        return {
          ok: true,
          app: "Google Chrome",
          window: "Inbox",
          elements: [
            { role: "Button", name: "Send" },
            { role: "Edit", name: "To", focused: true },
          ],
          more: true,
        };
      }
      if (request.do === "press") return { ok: true, how: "focused" };
      return { ok: true };
    });
    const hands = createWindowsHands({ binDir: "/nowhere", start: helper.start });
    expect(await hands.elements?.(120)).toEqual({
      app: "Google Chrome",
      window: "Inbox",
      elements: [
        { role: "Button", name: "Send" },
        { role: "Edit", name: "To", focused: true },
      ],
      more: true,
    });
    expect(await hands.press?.(2)).toBe("focused");
    await hands.scroll(0, -1);
    await hands.type("Café");
    expect(helper.requests.map(({ id: _, ...request }) => request)).toEqual([
      { do: "elements", max: 120 },
      { do: "press", index: 2 },
      { do: "scroll", dx: 0, dy: -1 },
      { do: "type", text: "Café" },
    ]);
  });

  it("presses a Mac's shortcut key as ctrl, and says there is no fn key", async () => {
    expect(windowsModifiers(["cmd", "shift"])).toEqual(["ctrl", "shift"]);
    expect(windowsModifiers(["cmd", "ctrl", "super"])).toEqual(["ctrl", "win"]);
    expect(() => windowsModifiers(["fn"])).toThrow("There is no fn key here");
    const helper = fakeHelper(() => ({ ok: true }));
    const hands = createWindowsHands({ binDir: "/nowhere", start: helper.start });
    await hands.keys("l", ["cmd"], 2);
    expect(helper.requests[0]).toMatchObject({ do: "keys", key: "l", mods: ["ctrl"], repeat: 2 });
  });

  it("switches to a running app, and starts one from the Start menu when it isn't", async () => {
    const helper = fakeHelper((request) => {
      if (request.do === "activate") {
        return request.app === "chrome"
          ? { ok: true, app: "Google Chrome" }
          : { ok: false, error: "not running" };
      }
      if (request.do === "launch") {
        return request.app === "spotify"
          ? { ok: true, app: "Spotify" }
          : { ok: false, error: `there is no app called ${request.app}` };
      }
      return { ok: false };
    });
    const hands = createWindowsHands({ binDir: "/nowhere", start: helper.start });
    expect(await hands.activate("chrome")).toBe("Google Chrome");
    expect(await hands.activate("spotify")).toBeUndefined();
    await hands.open("spotify", "app");
    await expect(hands.open("nothing", "app")).rejects.toThrow("There is no app called nothing.");
    await expect(hands.open("C:\\missing.txt", "other")).rejects.toThrow(
      "Couldn't open C:\\missing.txt.",
    );
    expect(helper.requests.at(-1)).toMatchObject({ do: "open", target: "C:\\missing.txt" });
  });

  it("passes the helper's own failure on as a sentence", async () => {
    const helper = fakeHelper(() => ({ ok: false, error: "no such element" }));
    const hands = createWindowsHands({ binDir: "/nowhere", start: helper.start });
    await expect(hands.press?.(9)).rejects.toThrow("No such element.");
  });

  it("says why when the helper can't be built", async () => {
    const hands = createWindowsHands({
      binDir: "/nowhere",
      start: async () => {
        throw new ScreenError("unsupported", "The Windows screen helper: the compiler is missing");
      },
    });
    await expect(hands.keys("a", [], 1)).rejects.toMatchObject({ code: "unsupported" });
    await expect(hands.open("spotify", "app")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("are the hands Windows gets", async () => {
    const hands = computerScreenHands({ binDir: "/nowhere", platform: "win32" });
    expect(hands.elements).toBeDefined();
    expect(hands.press).toBeDefined();
    expect(hands.copy).toBeDefined();
    await hands.close();
  });
});
