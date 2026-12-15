import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { varysHome } from "../core/paths.js";
import { lineage, processTable } from "../core/processes.js";
import type { JpegBytes } from "../core/providers.js";
import { runProgram, runProgramBytes } from "../core/run.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import {
  focusScript,
  hiddenClipboardTypes,
  linuxFocus,
  maxText,
  parseFocus,
  type ScreenFocus,
} from "./screen-focus.js";
import {
  parseFrontApp,
  parseIdle,
  parseWindows,
  windowsScreenHelperPath,
} from "./windows-screen.js";
import { clipboardHidden, frontWindow, linuxDisplay } from "./x11.js";

// What this computer's screen shows the user: whether the app in front holds a given process,
// such as the terminal or desktop app a chat runs in, how long the keyboard and mouse have been
// still, which app is in front, and a picture of the screen. Varys asks when a chat finishes, to
// tell whether the user sees its answer there, and can look at the screen as it looks through a
// camera. When the user talks to Varys, it reads what "this" on the screen is: the window, the
// selected text and the clipboard (`screen-focus.ts`). It names no app: the app in front is
// matched by process, up the chat's own process tree. macOS answers everything. Linux takes a
// picture (grim on Wayland, ImageMagick on X) and names the app in front on X, and reads its
// window, selection and clipboard there. Windows answers everything through a small helper
// Varys builds once (native/windows-screen.cs). Elsewhere every answer is "can't tell".

/** Runs a command and resolves with what it printed; rejects when it fails. */
export type RunCommand = (command: string, args: readonly string[]) => Promise<string>;

/** Runs a command that may print a picture: resolves with the bytes it printed. */
export type RunBytes = (command: string, args: readonly string[]) => Promise<Uint8Array>;

/** What a screen needs besides the quick commands, given in tests instead of the computer's own. */
export interface ScreenOptions {
  /** Runs the slower commands that take and shrink a picture. */
  runBytes?: RunBytes;
  /** The processes running now, with their parents; undefined where it can't tell. */
  processes?: () => Promise<ReadonlyMap<number, { ppid: number }> | undefined>;
  /** The environment, which says whether a Wayland or X display is there to take a picture of. */
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  /**
   * On Windows, the screen helper's path, built the first time it is asked for; undefined where
   * it can't be built. By default it is built in `binDir`.
   */
  windowsHelper?: () => Promise<string | undefined>;
  /** Where helpers Varys builds are kept: ~/.varys/bin unless said. */
  binDir?: string;
  log?: (line: string) => void;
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
  /** Starts no more commands, and resolves once those still running have ended. */
  close(): Promise<void>;
}

const maxDepth = 24;
/** How long one look at when the keyboard and mouse were last used serves every asker. */
const inputLookMs = 1000;
/** Big enough to read text on, small enough to send to a model often. */
export const screenPicture = { longSide: 1600, quality: 60 };
const { longSide, quality } = screenPicture;

const runCommand: RunCommand = (command, args) =>
  runProgram(command, args, { timeout: 2000, maxBuffer: 8 * 1024 * 1024 });

const runBytesCommand: RunBytes = (command, args) =>
  runProgramBytes(command, args, { timeout: 5000, maxBuffer: 16 * 1024 * 1024 });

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
  processes: ReadonlyMap<number, { ppid: number }>,
): boolean | undefined {
  for (const each of lineage(processes, pid, maxDepth)) {
    if (each === front) return true;
    if (apps.has(each)) return false;
  }
  return undefined;
}

export function createScreen(
  run: RunCommand = runCommand,
  platform: NodeJS.Platform = process.platform,
  options: ScreenOptions = {},
): Screen {
  const {
    runBytes = runBytesCommand,
    processes = processTable,
    env = process.env,
    now = Date.now,
  } = options;
  const mac = platform === "darwin";
  const linux = platform === "linux";
  const windows = platform === "win32";
  const windowsHelper =
    options.windowsHelper ??
    windowsScreenHelperPath(options.binDir ?? join(varysHome(), "bin"), options.log);
  /** What the Windows helper answers to `args`; undefined where it can't. */
  const askWindows = async (...args: string[]) => {
    const helper = await windowsHelper();
    return helper === undefined ? undefined : tryRun(helper, args);
  };
  /** The commands still running, which `close` waits for; once closed, none starts. */
  const running = new Set<Promise<unknown>>();
  let closed = false;
  const tracked = <T>(started: Promise<T>): Promise<T> => {
    running.add(started);
    const done = () => running.delete(started);
    started.then(done, done);
    return started;
  };
  /** Undefined where the command fails: a question Varys can't answer is "can't tell". */
  const tryRun = async (command: string, args: readonly string[]) =>
    closed ? undefined : tracked(run(command, args)).catch(() => undefined);
  /** A step of taking a picture: undefined when its command isn't installed, else what it said. */
  const step = async (command: string, args: readonly string[]) => {
    if (closed) return undefined;
    try {
      return await tracked(runBytes(command, args));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw new Error(`${command} failed: ${errorMessage(error)}`);
    }
  };
  /**
   * When the keyboard or mouse was last used, by the latest look: several parts ask every few
   * seconds, and askers within a second of each other share one look.
   */
  let lastInput: { at: number; used: Promise<number | undefined> } | undefined;
  const lookAtInput = async (): Promise<number | undefined> => {
    if (windows) {
      const out = await askWindows("idle");
      const ms = out === undefined ? undefined : parseIdle(out);
      return ms === undefined ? undefined : now() - ms;
    }
    const out = await tryRun("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const ns = out === undefined ? undefined : parseIdleNs(out);
    return ns === undefined ? undefined : now() - Math.round(ns / 1_000_000);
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
    const display = linuxDisplay(env);
    // grim can only scale by a factor, not to a size, so a Wayland picture keeps the screen's.
    if (display === "wayland") return step("grim", ["-t", "jpeg", "-q", String(quality), "-"]);
    if (display === undefined) return undefined;
    const fit = ["-resize", `${longSide}x${longSide}>`, "-quality", String(quality)];
    return step("import", ["-window", "root", ...fit, "jpg:-"]);
  };

  /**
   * On X11: the active window's class and title, the primary selection and the clipboard. A
   * Wayland desktop has no standard way to name the window in front, so it gives nothing.
   */
  const focusLinux = async () => {
    if (linuxDisplay(env) !== "x11") return undefined;
    const xclip = (selection: string, ...more: string[]) =>
      tryRun("xclip", ["-o", "-selection", selection, ...more]);
    const [window, primary, targets] = await Promise.all([
      frontWindow(tryRun),
      xclip("primary"),
      xclip("clipboard", "-t", "TARGETS"),
    ]);
    const clipboard = clipboardHidden(targets) ? undefined : await xclip("clipboard");
    const focus = linuxFocus({
      app: window?.app,
      window: window?.title,
      primary,
      targets,
      clipboard,
    });
    return focus.app === undefined && focus.selection === undefined && focus.clipboard === undefined
      ? undefined
      : focus;
  };

  /** On Windows: the main screen, shrunk by the helper itself. */
  const captureWindows = async (): Promise<JpegBytes | undefined> => {
    const helper = await windowsHelper();
    if (helper === undefined) return undefined;
    return step(helper, ["capture", String(longSide), String(quality)]);
  };

  return {
    async inFront(pid) {
      if (windows) {
        const out = await askWindows("windows");
        const table = out === undefined ? undefined : parseWindows(out);
        if (table?.front === undefined) return undefined;
        return runsIn(pid, table.front, table.apps, table.parents);
      }
      if (!mac) return undefined;
      const asn = await frontAsn();
      if (asn === undefined) return undefined;
      const [info, list, table] = await Promise.all([
        tryRun("lsappinfo", ["info", "-only", "pid", asn]),
        tryRun("lsappinfo", ["list"]),
        closed ? undefined : tracked(processes()),
      ]);
      const front = info === undefined ? undefined : parseFrontPid(info);
      if (front === undefined || list === undefined || table === undefined) return undefined;
      return runsIn(pid, front, parseAppPids(list), table);
    },
    async idleMs() {
      if (!mac && !windows) return undefined;
      if (lastInput === undefined || now() - lastInput.at >= inputLookMs) {
        lastInput = { at: now(), used: lookAtInput() };
      }
      const used = await lastInput.used;
      return used === undefined ? undefined : Math.max(0, now() - used);
    },
    async focus() {
      if (linux) return focusLinux();
      if (windows) {
        const printed = await askWindows("focus", String(maxText));
        return printed === undefined ? undefined : parseFocus(printed);
      }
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
      const picture = mac
        ? await captureMac()
        : linux
          ? await captureLinux()
          : windows
            ? await captureWindows()
            : undefined;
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
      if (windows) {
        const out = await askWindows("front");
        return out === undefined ? undefined : parseFrontApp(out);
      }
      if (!linux || linuxDisplay(env) !== "x11") return undefined;
      return (await frontWindow(tryRun))?.app;
    },
    async close() {
      closed = true;
      await Promise.allSettled([...running]);
    },
  };
}
