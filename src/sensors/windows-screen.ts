import { type ChildProcess, spawn } from "node:child_process";
import { z } from "zod";
import { copyToClipboard } from "./clipboard.js";
import {
  type Answer,
  createHelperRequests,
  helperError,
  parseElements,
  parseFront,
} from "./helper-requests.js";
import {
  type ElementList,
  type Modifier,
  ScreenError,
  type ScreenHands,
} from "./screen-control.js";
import { buildWindowsHelper, type WindowsHelper } from "./windows-helper.js";

// The Windows screen helper (native/windows-screen.cs): what screen.ts asks it, and Windows'
// hands for screen-control.ts, which keep it running and send it each move. It is built once,
// like the audio helper, with the C# compiler that comes with Windows.

export const windowsScreenHelper: WindowsHelper = {
  file: "windows-screen.cs",
  name: "varys-screen",
  what: "the Windows screen helper",
  references: [
    "System.Drawing.dll",
    "System.Web.Extensions.dll",
    "WPF\\UIAutomationClient.dll",
    "WPF\\UIAutomationTypes.dll",
    "WPF\\WindowsBase.dll",
    "Microsoft.CSharp.dll",
  ],
};

/**
 * The helper's path, built the first time it is asked for; undefined where it can't be built,
 * which is logged once. Every later ask shares the first. `signal` stops a build under way.
 */
export function windowsScreenHelperPath(
  binDir: string,
  log: (line: string) => void = () => {},
  signal?: AbortSignal,
): () => Promise<string | undefined> {
  let built: Promise<string | undefined> | undefined;
  return () => {
    built ??= buildWindowsHelper(windowsScreenHelper, binDir, log, undefined, signal).then(
      (result) => {
        if (result.ok) return result.path;
        if (!signal?.aborted) log(`Varys can't read the screen: ${result.reason}`);
        return undefined;
      },
      () => undefined,
    );
    return built;
  };
}

const pid = z.number().int().nonnegative();

const windowsAnswer = z.object({
  front: pid.optional(),
  apps: z.array(pid),
  parents: z.array(z.tuple([pid, pid])),
});

/** What `windows` says: the app in front, the processes with windows, and every parent. */
export interface WindowsTable {
  front: number | undefined;
  apps: Set<number>;
  parents: Map<number, { ppid: number }>;
}

/** The helper's `windows` answer, checked; undefined when it isn't what the helper prints. */
export function parseWindows(printed: string): WindowsTable | undefined {
  let json: unknown;
  try {
    json = JSON.parse(printed);
  } catch {
    return undefined;
  }
  const parsed = windowsAnswer.safeParse(json);
  if (!parsed.success) return undefined;
  return {
    front: parsed.data.front,
    apps: new Set(parsed.data.apps),
    parents: new Map(parsed.data.parents.map(([each, ppid]) => [each, { ppid }])),
  };
}

const idleAnswer = z.object({ idleMs: z.number().nonnegative() });

/** Milliseconds since the last input, from the helper's `idle` answer. */
export function parseIdle(printed: string): number | undefined {
  try {
    const parsed = idleAnswer.safeParse(JSON.parse(printed));
    return parsed.success ? parsed.data.idleMs : undefined;
  } catch {
    return undefined;
  }
}

const frontAnswer = z.object({ app: z.string().optional().catch(undefined) });

/** The app in front's name, from the helper's `front` answer. */
export function parseFrontApp(printed: string): string | undefined {
  try {
    const parsed = frontAnswer.safeParse(JSON.parse(printed));
    const app = parsed.success ? parsed.data.app?.trim() : undefined;
    return app === "" ? undefined : app;
  } catch {
    return undefined;
  }
}

/**
 * Modifiers as the helper names them. "cmd" is the shortcut key on a Mac, which on Windows is
 * ctrl, so an agent used to a Mac's "cmd+l" gets what it means. A keyboard's fn key never
 * reaches Windows.
 */
export function windowsModifiers(mods: readonly Modifier[]): string[] {
  const names = mods.map((mod) => {
    if (mod === "fn") {
      throw new ScreenError(
        "failed",
        "There is no fn key here: press the key it gives, e.g. home.",
      );
    }
    return mod === "cmd" ? "ctrl" : mod === "super" ? "win" : mod;
  });
  return [...new Set(names)];
}

export interface WindowsHandsOptions {
  binDir: string;
  log?: (line: string) => void;
  /** Starts the helper, and stops building it once `signal` aborts; a stand-in in tests. */
  start?: (signal: AbortSignal) => Promise<ChildProcess>;
}

export function createWindowsHands(options: WindowsHandsOptions): ScreenHands {
  const start =
    options.start ??
    (async (signal: AbortSignal) => {
      const built = await buildWindowsHelper(
        windowsScreenHelper,
        options.binDir,
        options.log ?? (() => {}),
        undefined,
        signal,
      );
      if (!built.ok) {
        throw new ScreenError("unsupported", `The Windows screen helper: ${built.reason}`);
      }
      return spawn(built.path, ["serve"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    });
  const helper = createHelperRequests(start);

  const ask = async (request: Record<string, unknown>): Promise<Answer> => {
    const answer = await helper.ask(request);
    if (answer.ok === true) return answer;
    throw helperError(answer);
  };

  return {
    async front() {
      return parseFront(await ask({ do: "front" }));
    },
    async elements(max): Promise<ElementList> {
      const answer = await ask({ do: "elements", max });
      return {
        ...parseFront(answer),
        elements: parseElements(answer.elements),
        more: answer.more === true,
      };
    },
    async press(index) {
      const answer = await ask({ do: "press", index });
      return typeof answer.how === "string" ? answer.how : "pressed";
    },
    async scroll(pagesX, pagesY, index) {
      // Left out of the request when undefined: the whole window.
      await ask({ do: "scroll", dx: pagesX, dy: pagesY, index });
    },
    async keys(key, mods, times) {
      await ask({ do: "keys", key, mods: windowsModifiers(mods), repeat: times });
    },
    async type(text) {
      await ask({ do: "type", text });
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
    copy: (text) => copyToClipboard(text, { platform: "win32" }),
    async open(target, kind) {
      try {
        await ask(kind === "app" ? { do: "launch", app: target } : { do: "open", target });
      } catch (error) {
        if (error instanceof ScreenError && error.code !== "failed") throw error;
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
