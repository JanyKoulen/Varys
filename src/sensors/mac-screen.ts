import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defined } from "../core/defined.js";
import { runProgram } from "../core/run.js";
import { hideSecrets } from "../core/secrets.js";
import { isRecord } from "../core/unknown.js";
import { copyToClipboard } from "./clipboard.js";
import { eachLine, stopProcess } from "./helper-process.js";
import {
  type ElementList,
  type FrontWindow,
  type ScreenElement,
  ScreenError,
  type ScreenHands,
} from "./screen-control.js";
import { compileSwift, swiftCompilerMissing, swiftHelperPath } from "./swift-helper.js";

// The Mac's hands for screen-control.ts: a small Swift program (native/mac-screen.swift) that
// reads the front window through the accessibility interface and presses, scrolls and types in
// it. It stays running, so a move costs a few milliseconds rather than a program's start, and
// it is built on the Mac the first time, as the audio and camera helpers are.

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.varys.screen</string>
</dict></plist>
`;

/** Builds the helper the first time and again when its source changes. */
async function buildMacScreen(
  binDir: string,
  log: (line: string) => void = () => {},
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const path = await swiftHelperPath(binDir, "mac-screen.swift", "varys-screen");
  if (existsSync(path)) return { ok: true, path };
  const missing = await swiftCompilerMissing();
  if (missing !== undefined) return { ok: false, reason: missing };
  log("building the Mac screen helper (once, about half a minute)…");
  await mkdir(binDir, { recursive: true });
  const plistPath = join(binDir, "varys-screen.plist");
  await writeFile(plistPath, plist);
  const failed = await compileSwift("mac-screen.swift", plistPath, path);
  return failed === undefined
    ? { ok: true, path }
    : { ok: false, reason: `building it failed: ${failed}` };
}

/** Starts the helper; a stand-in in tests. */
export type StartHelper = () => Promise<ChildProcess>;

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

/** How long one request may take: listing a large page is the slowest. */
const requestMs = 8000;

type Answer = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
/** Text the screen shows, with any key or password in it hidden before an agent reads it. */
const shown = (value: unknown) => (typeof value === "string" ? hideSecrets(value) : undefined);

function front(answer: Answer): FrontWindow {
  return defined({
    app: text(answer.app),
    window: shown(answer.window),
    focused: shown(answer.focused),
  });
}

/** The elements in the helper's answer, skipping any it wrote in a shape it shouldn't. */
export function parseElements(value: unknown): ScreenElement[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ScreenElement[] => {
    if (!isRecord(item) || typeof item.role !== "string") return [];
    return [
      {
        role: item.role,
        ...defined({
          name: shown(item.name),
          value: shown(item.value),
          focused: item.focused === true ? true : undefined,
          disabled: item.disabled === true ? true : undefined,
        }),
      },
    ];
  });
}

/** How the helper's "not running" reads once passed on. */
const notRunning = "Not running.";

export function createMacHands(options: MacHandsOptions): ScreenHands {
  const log = options.log ?? (() => {});
  const open = options.open ?? openCommand;
  const startHelper: StartHelper =
    options.start ??
    (async () => {
      const built = await buildMacScreen(options.binDir, log);
      if (!built.ok) throw new ScreenError("unsupported", `The Mac screen helper: ${built.reason}`);
      return spawn(built.path, [], { stdio: ["pipe", "pipe", "ignore"] });
    });

  let helper: Promise<ChildProcess> | undefined;
  /** The app the moves act in behind the user's window, by its process, sent with each one. */
  let aimed: number | undefined;
  let nextId = 1;
  const waiting = new Map<
    number,
    { resolve: (answer: Answer) => void; reject: (error: Error) => void }
  >();

  const failAll = (error: Error) => {
    for (const each of waiting.values()) each.reject(error);
    waiting.clear();
  };

  const running = (): Promise<ChildProcess> => {
    if (helper !== undefined) return helper;
    const starting = startHelper().then((child) => {
      eachLine(child.stdout, (line) => {
        let answer: unknown;
        try {
          answer = JSON.parse(line);
        } catch {
          return;
        }
        if (!isRecord(answer) || typeof answer.id !== "number") return;
        const entry = waiting.get(answer.id);
        if (entry === undefined) return;
        waiting.delete(answer.id);
        entry.resolve(answer);
      });
      const gone = () => {
        // The next move starts it again.
        if (helper === starting) helper = undefined;
        failAll(new ScreenError("failed", "The screen helper stopped; try again."));
      };
      child.once("exit", gone);
      child.once("error", gone);
      // A helper that stopped makes the next write fail with EPIPE; `gone` already answers that.
      child.stdin?.on("error", () => {});
      return child;
    });
    // A helper that can't be built or started is tried again on the next move.
    starting.catch(() => {
      if (helper === starting) helper = undefined;
    });
    helper = starting;
    return starting;
  };

  const ask = async (request: Record<string, unknown>): Promise<Answer> => {
    const child = await running();
    const id = nextId++;
    const answer = await new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new ScreenError("failed", "The app in front didn't answer in time."));
      }, requestMs);
      waiting.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin?.write(`${JSON.stringify({ ...request, id })}\n`);
    });
    if (answer.ok === true) return answer;
    if (answer.error === "untrusted") {
      throw new ScreenError("untrusted", "macOS hasn't allowed Accessibility for Varys.");
    }
    throw new ScreenError(
      "failed",
      typeof answer.error === "string"
        ? capitalized(answer.error)
        : "That didn't work; tell the user, or do it another way.",
    );
  };

  return {
    async front() {
      return front(await ask({ do: "front" }));
    },
    async elements(max): Promise<ElementList> {
      const answer = await ask({ do: "elements", max, pid: aimed });
      return {
        ...front(answer),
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
    async prepare() {
      await running().catch(() => {});
    },
    close() {
      const current = helper;
      helper = undefined;
      failAll(new ScreenError("failed", "Varys is stopping."));
      void current?.then(stopProcess, () => {});
    },
  };
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}
