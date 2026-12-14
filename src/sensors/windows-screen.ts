import { z } from "zod";
import { buildWindowsHelper, type WindowsHelper } from "./windows-helper.js";

// The Windows screen helper (native/windows-screen.cs): what screen.ts asks it, and what it
// answers. It is built once, like the audio helper, with the C# compiler that comes with Windows.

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
  ],
};

/**
 * The helper's path, built the first time it is asked for; undefined where it can't be built,
 * which is logged once. Every later ask shares the first.
 */
export function windowsScreenHelperPath(
  binDir: string,
  log: (line: string) => void = () => {},
): () => Promise<string | undefined> {
  let built: Promise<string | undefined> | undefined;
  return () => {
    built ??= buildWindowsHelper(windowsScreenHelper, binDir, log).then(
      (result) => {
        if (result.ok) return result.path;
        log(`Varys can't read the screen: ${result.reason}`);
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
