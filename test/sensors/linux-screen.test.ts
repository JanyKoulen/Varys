import { describe, expect, it } from "vitest";
import { runProgram } from "../../src/core/run.js";
import { createLinuxHands, parseGeometry, xdotoolKeys } from "../../src/sensors/linux-screen.js";

function fakeRun(answers: Record<string, string> = {}) {
  const runs: string[][] = [];
  return {
    runs,
    run: async (program: string, args: readonly string[]) => {
      runs.push([program, ...args]);
      const key = args.slice(0, 2).join(" ");
      return answers[key] ?? "";
    },
  };
}

const x11 = { DISPLAY: ":0" };

describe("xdotoolKeys", () => {
  it("names keys and modifiers as X does, with a Mac's cmd as ctrl", () => {
    expect(xdotoolKeys("l", ["cmd"])).toBe("ctrl+l");
    expect(xdotoolKeys("t", ["ctrl", "shift"])).toBe("ctrl+shift+t");
    expect(xdotoolKeys("pagedown", [])).toBe("Next");
    expect(xdotoolKeys("delete", [])).toBe("BackSpace");
    expect(xdotoolKeys("[", ["alt"])).toBe("alt+bracketleft");
    expect(xdotoolKeys("f5", [])).toBe("F5");
  });

  it("says there is no fn key to press", () => {
    expect(() => xdotoolKeys("left", ["fn"])).toThrow(/no fn key/);
  });
});

describe("parseGeometry", () => {
  it("reads the window's place and size", () => {
    expect(parseGeometry("WINDOW=4\nX=10\nY=20\nWIDTH=800\nHEIGHT=600\nSCREEN=0\n")).toEqual({
      x: 10,
      y: 20,
      width: 800,
      height: 600,
    });
    expect(parseGeometry("nothing")).toBeUndefined();
  });
});

describe("createLinuxHands", () => {
  it("scrolls the window in front with the wheel over its middle", async () => {
    const { run, runs } = fakeRun({
      "getactivewindow getwindowgeometry": "X=0\nY=0\nWIDTH=1000\nHEIGHT=500\n",
    });
    await createLinuxHands({ run, env: x11 }).scroll(0, -1);
    expect(runs.slice(1)).toEqual([
      ["xdotool", "mousemove", "500", "250"],
      ["xdotool", "click", "--repeat", "8", "--delay", "8", "5"],
    ]);
  });

  it("presses keys and types", async () => {
    const { run, runs } = fakeRun();
    const screen = createLinuxHands({ run, env: x11 });
    await screen.keys("l", ["cmd"], 1);
    await screen.type("hello");
    expect(runs).toEqual([
      ["xdotool", "key", "--clearmodifiers", "--repeat", "1", "--delay", "15", "ctrl+l"],
      ["xdotool", "type", "--delay", "4", "--", "hello"],
    ]);
  });

  it("brings an app's window to the front, and says when it has none", async () => {
    const { run, runs } = fakeRun({
      "search --onlyvisible": "71303171\n",
      "getwindowname 71303171": "Mozilla Firefox",
    });
    const screen = createLinuxHands({ run, env: x11 });
    expect(await screen.activate("fire.fox")).toBe("Mozilla Firefox");
    expect(runs[0]).toEqual(["xdotool", "search", "--onlyvisible", "--classname", "fire\\.fox"]);
    expect(runs[1]).toEqual(["xdotool", "windowactivate", "--sync", "71303171"]);
    const none = createLinuxHands({ run: fakeRun().run, env: x11 });
    expect(await none.activate("Nothing")).toBeUndefined();
  });

  it("names the app in front by its process", async () => {
    const { run } = fakeRun({
      "getactivewindow getwindowname": "Inbox - Mail\n",
      "getactivewindow getwindowpid": "4242\n",
    });
    const screen = createLinuxHands({
      run,
      env: x11,
      processName: async (pid) => (pid === 4242 ? "thunderbird" : undefined),
    });
    expect(await screen.front()).toEqual({ app: "thunderbird", window: "Inbox - Mail" });
  });

  it("says why it can't act without X11 or xdotool", async () => {
    const wayland = createLinuxHands({
      run: fakeRun().run,
      env: { WAYLAND_DISPLAY: "wayland-0" },
    });
    await expect(wayland.keys("a", [], 1)).rejects.toThrow(/Wayland/);
    // Its DISPLAY is for its X apps only: keys sent there would miss the Wayland window in front.
    const xwayland = createLinuxHands({
      run: fakeRun().run,
      env: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
    });
    await expect(xwayland.type("a")).rejects.toMatchObject({ code: "unsupported" });
    const missing = createLinuxHands({
      env: x11,
      run: async () => {
        throw Object.assign(new Error("spawn xdotool ENOENT"), { code: "ENOENT" });
      },
    });
    await expect(missing.type("a")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("tells a missing xdotool by its error code, and says other failures in a line", async () => {
    const missing = createLinuxHands({
      env: x11,
      run: (_program, args) => runProgram("varys-no-such-xdotool", args),
    });
    await expect(missing.type("a")).rejects.toThrow(/needs xdotool/);
    const failing = createLinuxHands({
      env: x11,
      run: (_program, args) =>
        runProgram(process.execPath, [
          "-e",
          "console.error('Can\\'t open display'); process.exit(1)",
          ...args,
        ]),
    });
    await expect(failing.type("a")).rejects.toMatchObject({
      code: "failed",
      message: "xdotool: Can't open display",
    });
  });

  it("says why it can't switch apps, rather than that none is open", async () => {
    const wayland = createLinuxHands({
      run: fakeRun().run,
      env: { WAYLAND_DISPLAY: "wayland-0" },
    });
    await expect(wayland.activate("Firefox")).rejects.toMatchObject({ code: "unsupported" });
    const missing = createLinuxHands({
      env: x11,
      run: async () => {
        throw Object.assign(new Error("spawn xdotool ENOENT"), { code: "ENOENT" });
      },
    });
    await expect(missing.activate("Firefox")).rejects.toThrow(/needs xdotool/);
  });
});
