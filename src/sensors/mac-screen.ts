import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProgram } from "../core/run.js";
import { copyToClipboard } from "./clipboard.js";
import {
  type Answer,
  createHelperRequests,
  helperError,
  parseElements,
  parseFront,
} from "./helper-requests.js";
import { type ElementList, ScreenError, type ScreenHands } from "./screen-control.js";
import { compileSwift, swiftCompilerMissing, swiftHelperPath } from "./swift-helper.js";

// The Mac's hands for screen-control.ts: a small Swift program (native/mac-screen.swift) that
// reads the front window through the accessibility interface and presses, scrolls and types in
// it. It stays running (helper-requests.ts), and it is built on the Mac the first time, as the
// audio and camera helpers are.

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.varys.screen</string>
</dict></plist>
`;

/** Builds the helper the first time and again when its source changes. */
async function buildMacScreen(
  binDir: string,
  log: (line: string) => void,
  signal: AbortSignal,
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const path = await swiftHelperPath(binDir, "mac-screen.swift", "varys-screen");
  if (existsSync(path)) return { ok: true, path };
  const missing = await swiftCompilerMissing();
  if (missing !== undefined) return { ok: false, reason: missing };
  log("building the Mac screen helper (once, about half a minute)…");
  await mkdir(binDir, { recursive: true });
  const plistPath = join(binDir, "varys-screen.plist");
  await writeFile(plistPath, plist);
  const failed = await compileSwift("mac-screen.swift", plistPath, path, [], signal);
  return failed === undefined
    ? { ok: true, path }
    : { ok: false, reason: `building it failed: ${failed}` };
}

/** Starts the helper, and stops building it once `signal` aborts; a stand-in in tests. */
export type StartHelper = (signal: AbortSignal) => Promise<ChildProcess>;

/** Runs `open`; a stand-in in tests. */
export type OpenCommand = (args: readonly string[]) => Promise<void>;

const openCommand: OpenCommand = async (args) => {
  await runProgram("open", args, { timeout: 15_000 });
};

export interface MacHandsOptions {
  binDir: string;
  log?: (line: string) => void;
  start?: StartHelper;
  open?: OpenCommand;
}

/** How the helper's "not running" reads once passed on. */
const notRunning = "Not running.";

export function createMacHands(options: MacHandsOptions): ScreenHands {
  const log = options.log ?? (() => {});
  const open = options.open ?? openCommand;
  const startHelper: StartHelper =
    options.start ??
    (async (signal) => {
      const built = await buildMacScreen(options.binDir, log, signal);
      if (!built.ok) throw new ScreenError("unsupported", `The Mac screen helper: ${built.reason}`);
      return spawn(built.path, [], { stdio: ["pipe", "pipe", "ignore"] });
    });

  const helper = createHelperRequests(startHelper);
  /** The app the moves act in behind the user's window, by its process, sent with each one. */
  let aimed: number | undefined;

  const ask = async (request: Record<string, unknown>): Promise<Answer> => {
    const answer = await helper.ask(request);
    if (answer.ok === true) return answer;
    if (answer.error === "untrusted") {
      throw new ScreenError("untrusted", "macOS hasn't allowed Accessibility for Varys.");
    }
    throw helperError(answer);
  };

  return {
    async front() {
      return parseFront(await ask({ do: "front" }));
    },
    async elements(max): Promise<ElementList> {
      const answer = await ask({ do: "elements", max, pid: aimed });
      return {
        ...parseFront(answer),
        elements: parseElements(answer.elements),
        more: answer.more === true,
      };
    },
    async press(index) {
      const answer = await ask({ do: "press", index, pid: aimed });
      return typeof answer.how === "string" ? answer.how : "pressed";
    },
    async scroll(pagesX, pagesY, index) {
      // Left out of the request when undefined: the whole window.
      await ask({ do: "scroll", dx: pagesX, dy: pagesY, index, pid: aimed });
    },
    async keys(key, mods, times) {
      // The Mac's Command key sits where a PC keyboard has its Windows key.
      const named = mods.map((mod) => (mod === "super" ? "cmd" : mod));
      await ask({ do: "keys", key, mods: named, repeat: times, pid: aimed });
    },
    async type(text) {
      await ask({ do: "type", text, pid: aimed });
    },
    async activate(app) {
      try {
        const answer = await ask({ do: "activate", app });
        return typeof answer.app === "string" ? answer.app : app;
      } catch (error) {
        if (error instanceof ScreenError && error.code === "failed") return undefined;
        throw error;
      }
    },
    async aim(app) {
      aimed = undefined;
      if (app === undefined) return undefined;
      try {
        const answer = await ask({ do: "aim", app });
        if (typeof answer.pid !== "number")
          throw new ScreenError("failed", `Couldn't find ${app}.`);
        aimed = answer.pid;
        return typeof answer.app === "string" ? answer.app : app;
      } catch (error) {
        // Only an app that isn't running is one to start; any other failure is said as it is.
        if (error instanceof ScreenError && error.message === notRunning) return undefined;
        throw error;
      }
    },
    copy: (text) => copyToClipboard(text, { platform: "darwin" }),
    async open(target, kind, behind) {
      // -g: "Do not bring the application to the foreground."
      const where = behind === true ? ["-g"] : [];
      try {
        await open([...where, ...(kind === "app" ? ["-a", target] : [target])]);
      } catch (error) {
        throw new ScreenError(
          "failed",
          kind === "app" ? `There is no app called ${target}.` : `Couldn't open ${target}.`,
          { cause: error },
        );
      }
    },
    prepare: () => helper.prepare(),
    close: () => helper.close(),
  };
}
