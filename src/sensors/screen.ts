import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JpegBytes } from "../core/providers.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import {
  focusScript,
  hiddenClipboardTypes,
  hiddenLinuxClipboardTypes,
  linuxFocus,
  maxText,
  parseFocus,
  type ScreenFocus,
} from "./screen-focus.js";

// What this computer's screen shows the user: whether the app in front holds a given process,
// such as the terminal or desktop app a chat runs in, how long the keyboard and mouse have been
// still, which app is in front, and a picture of the screen. Varys asks when a chat finishes, to
// tell whether the user sees its answer there, and can look at the screen as it looks through a
// camera. When the user talks to Varys, it reads what "this" on the screen is: the window, the
// selected text and the clipboard (`screen-focus.ts`). It names no app: the app in front is
// matched by process, up the chat's own process tree. macOS answers everything. Linux takes a picture (grim on Wayland, ImageMagick on X) and names
// the app in front on X, and reads its window, selection and clipboard there. Elsewhere every
// answer is "can't tell".

/** Runs a command and resolves with what it printed; rejects when it fails. */
export type RunCommand = (command: string, args: readonly string[]) => Promise<string>;

/** Runs a command that may print a picture: resolves with the bytes it printed. */
export type RunBytes = (command: string, args: readonly string[]) => Promise<Uint8Array>;

/** What a screen needs besides the quick commands, given in tests instead of the computer's own. */
export interface ScreenOptions {
  /** Runs the slower commands that take and shrink a picture. */
  runBytes?: RunBytes;
  /** The environment, which says whether a Wayland or X display is there to take a picture of. */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface Screen {
  /**
   * Whether the app in front holds this process, e.g. Claude Code's: true when it runs in that
   * app, false when it runs in another app, undefined when Varys can't tell, as for a process
   * outside every app (a detached tmux) or on a system Varys can't ask.
   */
  inFront(pid: number): Promise<boolean | undefined>;
  /** How long since the user last typed or moved the mouse, in milliseconds, if Varys can tell. */
  idleMs(): Promise<number | undefined>;
  /** What the screen shows the user now: the app in front, its window, selection and clipboard. */
  focus(): Promise<ScreenFocus | undefined>;
  /**
   * A picture of the screen as a JPEG, no more than 1600 px on its long side (on Wayland, the
   * screen's own size), or undefined where Varys can't take one here. Throws when taking one
   * failed, with why.
   */
  capture(): Promise<JpegBytes | undefined>;
  /** The name of the app in front, as the user knows it ("Mail", "Finder"), if Varys can tell. */
  frontApp(): Promise<string | undefined>;
}

const maxDepth = 24;
/** Big enough to read text on, small enough to send to a model often. */
const longSide = 1600;
const quality = 60;

function runCommand(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 }, (error, out) =>
      error === null ? resolve(out) : reject(error),
    );
  });
}

function runBytesCommand(command: string, args: readonly string[]): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: "buffer", timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
      (error, out) => (error === null ? resolve(out) : reject(error)),
    );
  });
}

/** Parent process ids from `ps -A -o pid=,ppid=`. */
export function parseParents(text: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (match !== null) parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
}

/** The process ids of every app, from `lsappinfo list`. */
export function parseAppPids(text: string): Set<number> {
  return new Set([...text.matchAll(/\bpid\s*=\s*(\d+)/g)].map((match) => Number(match[1])));
}

/** The app in front's process id, from `lsappinfo info -only pid <front>`: `"pid"=413`. */
export function parseFrontPid(text: string): number | undefined {
  const match = /"?pid"?\s*=\s*(\d+)/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

/** The app's name, from `lsappinfo info -only name <front>`: `"LSDisplayName"="Mail"`. */
export function parseAppName(text: string): string | undefined {
  const match = /"?(?:LSDisplayName|name)"?\s*=\s*"([^"]+)"/.exec(text);
  return match?.[1];
}

/** The longer side of a picture in pixels, from `sips -g pixelWidth -g pixelHeight`. */
export function parseLongSide(text: string): number | undefined {
  const sides = [...text.matchAll(/pixel(?:Width|Height):\s*(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  return sides.length === 0 ? undefined : Math.max(...sides);
}

/** The window in front, from `xprop -root _NET_ACTIVE_WINDOW`; undefined when there is none. */
export function parseActiveWindow(text: string): string | undefined {
  const match = /#\s*(0x[0-9a-f]+)/i.exec(text);
  return match === null || Number(match[1]) === 0 ? undefined : match[1];
}

/** The app's name from `xprop -id <window> WM_CLASS`: the second string, its class. */
export function parseWindowClass(text: string): string | undefined {
  const names = [...text.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
  return names[1] || names[0] || undefined;
}

/** Nanoseconds since the last input, from `ioreg -c IOHIDSystem`. */
export function parseIdleNs(text: string): number | undefined {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Whether `pid` runs in the app `front`: walks up its parents to the first app among `apps`.
 * Undefined when it reaches none.
 */
export function runsIn(
  pid: number,
  front: number,
  apps: ReadonlySet<number>,
  parents: ReadonlyMap<number, number>,
): boolean | undefined {
  let current: number | undefined = pid;
  for (let depth = 0; depth < maxDepth && current !== undefined && current > 1; depth += 1) {
    if (current === front) return true;
    if (apps.has(current)) return false;
    current = parents.get(current);
  }
  return undefined;
}

export function createScreen(
  run: RunCommand = runCommand,
  platform: NodeJS.Platform = process.platform,
  options: ScreenOptions = {},
): Screen {
  const { runBytes = runBytesCommand, env = process.env } = options;
  const mac = platform === "darwin";
  const linux = platform === "linux";
  /** Undefined where the command fails: a question Varys can't answer is "can't tell". */
  const tryRun = (command: string, args: readonly string[]) =>
    run(command, args).catch(() => undefined);
  /** A step of taking a picture: undefined when its command isn't installed, else what it said. */
  const step = async (command: string, args: readonly string[]) => {
    try {
      return await runBytes(command, args);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw new Error(`${command} failed: ${errorMessage(error)}`);
    }
  };
  const frontAsn = async () => (await tryRun("lsappinfo", ["front"]))?.trim() || undefined;

  /** Takes the picture into a private folder of its own and shrinks it, then removes the folder. */
  const captureMac = async (): Promise<JpegBytes | undefined> => {
    const dir = await mkdtemp(join(tmpdir(), "varys-screen-"));
    try {
      const full = join(dir, "screen.jpg");
      const small = join(dir, "small.jpg");
      if ((await step("screencapture", ["-x", "-m", "-t", "jpg", full])) === undefined) {
        return undefined;
      }
      const size = await step("sips", ["-g", "pixelWidth", "-g", "pixelHeight", full]);
      const side = size === undefined ? undefined : parseLongSide(new TextDecoder().decode(size));
      // sips also enlarges a smaller picture, so it only resizes one that is too big.
      const resize = side !== undefined && side > longSide ? ["-Z", String(longSide)] : [];
      const shrink = ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), ...resize];
      if ((await step("sips", [...shrink, full, "--out", small])) === undefined) {
        return await readFile(full);
      }
      return await readFile(small);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  /** The picture as the command prints it, or undefined with no display or no command. */
  const captureLinux = async (): Promise<JpegBytes | undefined> => {
    // grim can only scale by a factor, not to a size, so a Wayland picture keeps the screen's.
    if (env.WAYLAND_DISPLAY) return step("grim", ["-t", "jpeg", "-q", String(quality), "-"]);
    if (!env.DISPLAY) return undefined;
    const fit = ["-resize", `${longSide}x${longSide}>`, "-quality", String(quality)];
    return step("import", ["-window", "root", ...fit, "jpg:-"]);
  };

  /**
   * On X11: the active window's class and title, the primary selection and the clipboard. A
   * Wayland desktop has no standard way to name the window in front, so it gives nothing.
   */
  const focusLinux = async () => {
    if (env.WAYLAND_DISPLAY || !env.DISPLAY) return undefined;
    const root = await tryRun("xprop", ["-root", "_NET_ACTIVE_WINDOW"]);
    const window = root === undefined ? undefined : parseActiveWindow(root);
    const xclip = (selection: string, ...more: string[]) =>
      tryRun("xclip", ["-o", "-selection", selection, ...more]);
    const [properties, primary, targets] = await Promise.all([
      window === undefined
        ? undefined
        : tryRun("xprop", ["-id", window, "WM_CLASS", "_NET_WM_NAME", "WM_NAME"]),
      xclip("primary"),
      xclip("clipboard", "-t", "TARGETS"),
    ]);
    const hidden = targets
      ?.split("\n")
      .some((type) => hiddenLinuxClipboardTypes.includes(type.trim()));
    const clipboard = hidden === true ? undefined : await xclip("clipboard");
    const windowClass = properties?.split("\n").find((line) => line.startsWith("WM_CLASS"));
    const focus = linuxFocus({
      app: windowClass === undefined ? undefined : parseWindowClass(windowClass),
      names: properties,
      primary,
      targets,
      clipboard,
    });
    return focus.app === undefined && focus.selection === undefined && focus.clipboard === undefined
      ? undefined
      : focus;
  };

  return {
    async inFront(pid) {
      if (!mac) return undefined;
      const asn = await frontAsn();
      if (asn === undefined) return undefined;
      const [info, list, table] = await Promise.all([
        tryRun("lsappinfo", ["info", "-only", "pid", asn]),
        tryRun("lsappinfo", ["list"]),
        tryRun("ps", ["-A", "-o", "pid=,ppid="]),
      ]);
      const front = info === undefined ? undefined : parseFrontPid(info);
      if (front === undefined || list === undefined || table === undefined) return undefined;
      return runsIn(pid, front, parseAppPids(list), parseParents(table));
    },
    async idleMs() {
      if (!mac) return undefined;
      const out = await tryRun("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
      const ns = out === undefined ? undefined : parseIdleNs(out);
      return ns === undefined ? undefined : Math.round(ns / 1_000_000);
    },
    async focus() {
      if (linux) return focusLinux();
      if (!mac) return undefined;
      const printed = await tryRun("osascript", [
        "-l",
        "JavaScript",
        "-e",
        focusScript,
        String(maxText),
        JSON.stringify(hiddenClipboardTypes),
      ]);
      return printed === undefined ? undefined : parseFocus(printed);
    },
    async capture() {
      const picture = mac ? await captureMac() : linux ? await captureLinux() : undefined;
      if (picture?.length === 0) throw new Error("The screen picture came out empty.");
      return picture;
    },
    async frontApp() {
      if (mac) {
        const asn = await frontAsn();
        const info =
          asn === undefined ? undefined : await tryRun("lsappinfo", ["info", "-only", "name", asn]);
        return info === undefined ? undefined : parseAppName(info);
      }
      if (!linux || !env.DISPLAY) return undefined;
      const root = await tryRun("xprop", ["-root", "_NET_ACTIVE_WINDOW"]);
      const window = root === undefined ? undefined : parseActiveWindow(root);
      const info =
        window === undefined ? undefined : await tryRun("xprop", ["-id", window, "WM_CLASS"]);
      return info === undefined ? undefined : parseWindowClass(info);
    },
  };
}
