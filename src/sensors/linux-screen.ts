import { readFile } from "node:fs/promises";
import { defined } from "../core/defined.js";
import { runProgram } from "../core/run.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import { copyToClipboard } from "./clipboard.js";
import {
  type FrontWindow,
  type Modifier,
  ScreenError,
  type ScreenHands,
} from "./screen-control.js";
import { linuxDisplay } from "./x11.js";

// Linux's hands for screen-control.ts, through xdotool on an X11 desktop: keys, typing,
// scrolling and bringing an app's window to the front. Reading what a window shows needs the
// desktop's accessibility bus, which isn't wired yet, so pressing things by their words is left
// out here and the agent uses keys instead. Wayland lets no program press keys in others
// without the desktop's own permission, so there it says so.

/** Runs xdotool or another program and resolves with what it printed; a stand-in in tests. */
export type RunProgram = (program: string, args: readonly string[]) => Promise<string>;

const defaultRun: RunProgram = (program, args) => runProgram(program, args, { timeout: 10_000 });

/** Keys by the names screen-control.ts uses, as X names them. */
const keyNames: Record<string, string> = {
  return: "Return",
  enter: "Return",
  tab: "Tab",
  space: "space",
  delete: "BackSpace",
  backspace: "BackSpace",
  forwarddelete: "Delete",
  escape: "Escape",
  esc: "Escape",
  home: "Home",
  end: "End",
  pageup: "Prior",
  pagedown: "Next",
  left: "Left",
  right: "Right",
  up: "Up",
  down: "Down",
  "+": "plus",
  "-": "minus",
  "=": "equal",
  "/": "slash",
  "\\": "backslash",
  "[": "bracketleft",
  "]": "bracketright",
  ",": "comma",
  ".": "period",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
};

/**
 * Modifiers as X names them. "cmd" is the shortcut key on a Mac, which on Linux is ctrl, so an
 * agent used to a Mac's "cmd+l" gets what it means. A keyboard's fn key never reaches X.
 */
const modNames: Record<Modifier, string | undefined> = {
  cmd: "ctrl",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  super: "super",
  fn: undefined,
};

/** `ctrl+shift+t` as xdotool presses it. */
export function xdotoolKeys(key: string, mods: readonly Modifier[]): string {
  const named = keyNames[key.toLowerCase()] ?? (/^f\d{1,2}$/i.test(key) ? key.toUpperCase() : key);
  const modifiers = mods.map((mod) => {
    const name = modNames[mod];
    if (name === undefined) {
      throw new ScreenError(
        "failed",
        "There is no fn key here: press the key it gives, e.g. home.",
      );
    }
    return name;
  });
  return [...modifiers, named].join("+");
}

/** The numbers in `xdotool getwindowgeometry --shell`. */
export function parseGeometry(
  text: string,
): { x: number; y: number; width: number; height: number } | undefined {
  const value = (name: string) => {
    const match = new RegExp(`^${name}=(-?\\d+)`, "m").exec(text);
    return match === null ? undefined : Number(match[1]);
  };
  const [x, y, width, height] = ["X", "Y", "WIDTH", "HEIGHT"].map(value);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  return { x, y, width, height };
}

/** How far one wheel click scrolls in most Linux apps: three lines. */
const pixelsPerClick = 50;

/** A name as a pattern xdotool matches literally, letter case aside. */
function literal(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface LinuxHandsOptions {
  run?: RunProgram;
  env?: NodeJS.ProcessEnv;
  /** Reads a process's name from /proc; a stand-in in tests. */
  processName?: (pid: number) => Promise<string | undefined>;
}

export function createLinuxHands(options: LinuxHandsOptions = {}): ScreenHands {
  const run = options.run ?? defaultRun;
  const env = options.env ?? process.env;
  const processName =
    options.processName ??
    ((pid: number) =>
      readFile(`/proc/${pid}/comm`, "utf8").then(
        (name) => name.trim(),
        () => undefined,
      ));

  const xdotool = async (args: readonly string[]): Promise<string> => {
    const display = linuxDisplay(env);
    if (display !== "x11") {
      throw new ScreenError(
        "unsupported",
        display === undefined
          ? "There is no desktop to act on here; tell the user, or do it another way."
          : "Acting on the screen needs an X11 session; Wayland doesn't let other programs press keys. Tell the user, or do it another way.",
      );
    }
    try {
      return await run("xdotool", args);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        throw new ScreenError(
          "unsupported",
          "Acting on the screen needs xdotool: install it with the system's package manager.",
        );
      }
      throw new ScreenError("failed", `xdotool: ${errorMessage(error)}`, { cause: error });
    }
  };

  const windowGeometry = async () =>
    parseGeometry(await xdotool(["getactivewindow", "getwindowgeometry", "--shell"]));

  return {
    async front(): Promise<FrontWindow> {
      // Asked apart: a window that doesn't say its process still has a name.
      const ask = (what: string) =>
        xdotool(["getactivewindow", what]).then(
          (out) => out.trim(),
          () => "",
        );
      const [window, pid] = await Promise.all([ask("getwindowname"), ask("getwindowpid")]);
      const app = /^\d+$/.test(pid) ? await processName(Number(pid)) : undefined;
      return defined({ app, window: window === "" ? undefined : window });
    },
    async scroll(pagesX, pagesY) {
      const box = await windowGeometry();
      if (box === undefined) throw new ScreenError("failed", "No window is in front.");
      await xdotool([
        "mousemove",
        String(Math.round(box.x + box.width / 2)),
        String(Math.round(box.y + box.height / 2)),
      ]);
      for (const [pages, extent, forward, back] of [
        [pagesY, box.height, "4", "5"],
        [pagesX, box.width, "6", "7"],
      ] as const) {
        if (pages === 0) continue;
        const clicks = Math.max(1, Math.round((Math.abs(pages) * 0.8 * extent) / pixelsPerClick));
        await xdotool([
          "click",
          "--repeat",
          String(clicks),
          "--delay",
          "8",
          pages > 0 ? forward : back,
        ]);
      }
    },
    async keys(key, mods, times) {
      await xdotool([
        "key",
        "--clearmodifiers",
        "--repeat",
        String(times),
        "--delay",
        "15",
        xdotoolKeys(key, mods),
      ]);
    },
    async type(text) {
      await xdotool(["type", "--delay", "4", "--", text]);
    },
    async activate(app) {
      for (const how of ["--classname", "--class", "--name"]) {
        // xdotool says nothing found by failing; no X11 or no xdotool still says why.
        const found = await xdotool(["search", "--onlyvisible", how, literal(app)]).catch(
          (error: unknown) => {
            if (error instanceof ScreenError && error.code === "failed") return "";
            throw error;
          },
        );
        const id = found.split("\n")[0]?.trim();
        if (id === undefined || id === "") continue;
        await xdotool(["windowactivate", "--sync", id]);
        const name = (await xdotool(["getwindowname", id]).catch(() => "")).trim();
        return name === "" ? app : name;
      }
      return undefined;
    },
    copy: (text) => copyToClipboard(text, { platform: "linux" }),
    async open(target, kind) {
      if (kind === "app") {
        throw new ScreenError("failed", `No window of ${target} is open; open it another way.`);
      }
      try {
        await run("xdg-open", [target]);
      } catch (error) {
        throw new ScreenError("failed", `Couldn't open ${target}.`, { cause: error });
      }
    },
    close() {},
  };
}
