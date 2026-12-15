import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseProcessTable } from "../../src/core/processes.js";
import {
  createScreen,
  parseAppName,
  parseAppPids,
  parseFrontPid,
  parseIdleNs,
  parseLongSide,
  type RunBytes,
  runsIn,
  type ScreenOptions,
} from "../../src/sensors/screen.js";

// A Mac with Terminal (500) and the Claude app (600) open. Claude Code (900) runs in Terminal
// under a shell; another (950) in the Claude app; a third (990) in a tmux server outside apps.
const ps = parseProcessTable(`
    1     0 /sbin/launchd
  500     1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal
  600     1 /Applications/Claude.app/Contents/MacOS/Claude
  700   500 login -pf ann
  710   700 -zsh
  900   710 claude
  950   600 claude
  980     1 tmux new -d
  990   980 claude
`);
const list = `
 1) "Terminal" ASN:0x0-0x1d01d:
    bundleID="com.apple.Terminal"
    pid = 500 type="Foreground" flavor=3 Version="455"
 2) "Claude" ASN:0x0-0x2e02e:
    bundleID="com.anthropic.claudefordesktop"
    pid = 600 type="Foreground" flavor=3 Version="1.0"
`;

function mac(
  front: { asn: string; pid: number } | undefined,
  idleNs = 12_000_000_000,
  processes: ScreenOptions["processes"] = async () => ps,
) {
  const calls: string[] = [];
  const screen = createScreen(
    async (command, args) => {
      calls.push([command, ...args].join(" "));
      if (command === "lsappinfo" && args[0] === "front") {
        if (front === undefined) throw new Error("no front app");
        return `${front.asn}\n`;
      }
      if (command === "lsappinfo" && args.includes("name")) return '"LSDisplayName"="Terminal"\n';
      if (command === "lsappinfo" && args[0] === "info") return `"pid"=${front?.pid}\n`;
      if (command === "lsappinfo" && args[0] === "list") return list;
      if (command === "ioreg") return `    | |   "HIDIdleTime" = ${idleNs}\n`;
      throw new Error(`unexpected ${command}`);
    },
    "darwin",
    { processes },
  );
  return { screen, calls };
}

describe("screen", () => {
  it("reads the macOS tools' output", () => {
    expect([...parseAppPids(list)]).toEqual([500, 600]);
    expect(parseFrontPid('"pid"=413\n')).toBe(413);
    expect(parseFrontPid("")).toBeUndefined();
    expect(parseIdleNs('"HIDIdleTime" = 5000000000')).toBe(5_000_000_000);
  });

  it("finds the app a process runs in, up its parents", () => {
    const apps = parseAppPids(list);
    expect(runsIn(900, 500, apps, ps)).toBe(true);
    // Under the Claude app, which isn't in front.
    expect(runsIn(950, 500, apps, ps)).toBe(false);
    // Outside every app: Varys can't tell.
    expect(runsIn(990, 500, apps, ps)).toBeUndefined();
  });

  it("says whether a chat's app is in front on a Mac", async () => {
    const terminal = mac({ asn: "ASN:0x0-0x1d01d:", pid: 500 });
    expect(await terminal.screen.inFront(900)).toBe(true);
    expect(await terminal.screen.inFront(950)).toBe(false);
    expect(terminal.calls).toContain("lsappinfo info -only pid ASN:0x0-0x1d01d:");

    const claude = mac({ asn: "ASN:0x0-0x2e02e:", pid: 600 });
    expect(await claude.screen.inFront(950)).toBe(true);
    expect(await claude.screen.inFront(900)).toBe(false);
  });

  it("can't tell when the tools fail, or on another system", async () => {
    expect(await mac(undefined).screen.inFront(900)).toBeUndefined();
    const terminal = { asn: "ASN:0x0-0x1d01d:", pid: 500 };
    expect(await mac(terminal, 0, async () => undefined).screen.inFront(900)).toBeUndefined();
    const linux = createScreen(async () => {
      throw new Error("never asked");
    }, "linux");
    expect(await linux.inFront(900)).toBeUndefined();
    expect(await linux.idleMs()).toBeUndefined();
  });

  it("says how long the keyboard and mouse have been still", async () => {
    // A clock that stands still, as the real one may move on a millisecond during the look.
    const screen = createScreen(async () => '    | |   "HIDIdleTime" = 12000000000\n', "darwin", {
      now: () => 50_000,
    });
    expect(await screen.idleMs()).toBe(12_000);
  });

  it("shares one look at the keyboard and mouse among askers within a second", async () => {
    let clock = 50_000;
    let looks = 0;
    const screen = createScreen(
      async () => {
        looks += 1;
        return '"HIDIdleTime" = 2000000000';
      },
      "darwin",
      { now: () => clock },
    );
    expect(await Promise.all([screen.idleMs(), screen.idleMs()])).toEqual([2000, 2000]);
    clock += 500;
    // The same look, still counted from when it was taken.
    expect(await screen.idleMs()).toBe(2500);
    expect(looks).toBe(1);
    clock += 600;
    expect(await screen.idleMs()).toBe(2000);
    expect(looks).toBe(2);
  });

  it("names the app in front", async () => {
    expect(parseAppName('"LSDisplayName"="Mail"\n')).toBe("Mail");
    expect(parseAppName('name="Finder"')).toBe("Finder");
    expect(parseAppName("")).toBeUndefined();
    const terminal = mac({ asn: "ASN:0x0-0x1d01d:", pid: 500 });
    expect(await terminal.screen.frontApp()).toBe("Terminal");
    expect(terminal.calls).toContain("lsappinfo info -only name ASN:0x0-0x1d01d:");
    expect(await mac(undefined).screen.frontApp()).toBeUndefined();

    const x = createScreen(
      async (command, args) => {
        if (command !== "xprop") throw new Error(`unexpected ${command}`);
        return args[0] === "-root"
          ? "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007\n"
          : 'WM_CLASS(STRING) = "files", "Files"\n';
      },
      "linux",
      { env: { DISPLAY: ":0" } },
    );
    expect(await x.frontApp()).toBe("Files");
    // A Wayland desktop sets DISPLAY too, for its X apps, but X's tools can't see its own.
    const xwayland = createScreen(
      async () => {
        throw new Error("never asked");
      },
      "linux",
      { env: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" } },
    );
    expect(await xwayland.frontApp()).toBeUndefined();
    const failing = createScreen(
      async () => {
        throw new Error("no window");
      },
      "linux",
      { env: { DISPLAY: ":0" } },
    );
    expect(await failing.frontApp()).toBeUndefined();
  });

  it("takes a picture on a Mac, shrinks it and removes its folder", async () => {
    expect(parseLongSide("  pixelWidth: 2880\n  pixelHeight: 1800\n")).toBe(2880);
    const calls: string[][] = [];
    let folder = "";
    const runBytes: RunBytes = async (command, args) => {
      calls.push([command, ...args]);
      if (command === "screencapture") {
        const file = args.at(-1) ?? "";
        folder = dirname(file);
        await writeFile(file, "full");
        return new Uint8Array();
      }
      if (args[0] === "-g")
        return new TextEncoder().encode("  pixelWidth: 2880\n  pixelHeight: 1800\n");
      await writeFile(args.at(-1) ?? "", "small");
      return new Uint8Array();
    };
    const screen = createScreen(async () => "", "darwin", { runBytes });
    expect(Buffer.from((await screen.capture()) ?? []).toString()).toBe("small");
    expect(calls.map((call) => call[0])).toEqual(["screencapture", "sips", "sips"]);
    expect(calls[0]).toContain("-x");
    expect(calls[2]).toEqual(expect.arrayContaining(["-Z", "1600", "formatOptions", "60"]));
    expect(existsSync(folder)).toBe(false);
  });

  it("removes the picture's folder when shrinking it fails, and says why", async () => {
    let folder = "";
    const runBytes: RunBytes = async (command, args) => {
      if (command === "screencapture") {
        folder = dirname(args.at(-1) ?? "");
        await writeFile(args.at(-1) ?? "", "full");
        return new Uint8Array();
      }
      throw new Error("bad picture");
    };
    const screen = createScreen(async () => "", "darwin", { runBytes });
    await expect(screen.capture()).rejects.toThrow("sips failed: bad picture");
    expect(existsSync(folder)).toBe(false);
  });

  it("takes a picture on Linux with the display's own tool", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff]);
    const linux = (env: Record<string, string>, installed = true) => {
      const calls: string[] = [];
      const runBytes: RunBytes = async (command, args) => {
        calls.push([command, ...args].join(" "));
        if (!installed)
          throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
        return jpeg;
      };
      return { screen: createScreen(async () => "", "linux", { runBytes, env }), calls };
    };

    const wayland = linux({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" });
    expect(await wayland.screen.capture()).toEqual(jpeg);
    expect(wayland.calls).toEqual(["grim -t jpeg -q 60 -"]);

    const x = linux({ DISPLAY: ":0" });
    expect(await x.screen.capture()).toEqual(jpeg);
    expect(x.calls).toEqual(["import -window root -resize 1600x1600> -quality 60 jpg:-"]);

    const none = linux({});
    expect(await none.screen.capture()).toBeUndefined();
    expect(none.calls).toEqual([]);
    expect(await linux({ DISPLAY: ":0" }, false).screen.capture()).toBeUndefined();
  });

  it("says why a picture failed", async () => {
    const screen = createScreen(async () => "", "linux", {
      env: { DISPLAY: ":0" },
      runBytes: async () => {
        throw new Error("unable to open X server");
      },
    });
    await expect(screen.capture()).rejects.toThrow("import failed: unable to open X server");
  });

  it("can't take a picture or name the app on Windows without its helper", async () => {
    const never = async (): Promise<never> => {
      throw new Error("never asked");
    };
    const windows = createScreen(never, "win32", {
      runBytes: never,
      env: { DISPLAY: ":0" },
      windowsHelper: async () => undefined,
    });
    expect(await windows.capture()).toBeUndefined();
    expect(await windows.frontApp()).toBeUndefined();
  });

  it("waits on close for the commands still running, and starts none after", async () => {
    let finish = () => {};
    const asked: string[] = [];
    const screen = createScreen(
      (command) => {
        asked.push(command);
        return new Promise((resolve) => {
          finish = () => resolve("");
        });
      },
      "win32",
      { windowsHelper: async () => "varys-screen.exe" },
    );
    const answer = screen.frontApp();
    await vi.waitFor(() => expect(asked).toEqual(["varys-screen.exe"]));
    let closed = false;
    const closing = screen.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    finish();
    await closing;
    await answer;
    expect(await screen.frontApp()).toBeUndefined();
    expect(asked).toHaveLength(1);
  });
});
