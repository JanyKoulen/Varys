import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defined } from "../core/defined.js";
import { ProgramError, runProgram } from "../core/run.js";
import { errorMessage } from "../core/unknown.js";

// Building Varys's small C# programs on Windows: the audio helper (windows-audio.ts) and the
// screen helper (windows-screen.ts). Each is built from its source in native/ with the C#
// compiler that comes with Windows, as part of .NET Framework 4, the first time and again
// whenever its source changes, so Varys ships no binaries. The sources are written for that
// compiler's C# 5.

/** A helper's source in native/, e.g. "windows-audio.cs". */
function windowsSource(file: string): string {
  return fileURLToPath(new URL(`../../native/${file}`, import.meta.url));
}

/** The C# compiler that ships with Windows, as part of .NET Framework 4. */
export function findWindowsCompiler(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const windows = env.SystemRoot ?? env.windir ?? env.WINDIR ?? "C:\\Windows";
  for (const folder of ["Framework64", "Framework"]) {
    const path = join(windows, "Microsoft.NET", folder, "v4.0.30319", "csc.exe");
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** Where a helper built from this source goes, named by the source's hash: `varys-audio-<hash>.exe`. */
export async function windowsHelperPath(
  binDir: string,
  file: string,
  name: string,
): Promise<string> {
  const source = await readFile(windowsSource(file));
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  return join(binDir, `${name}-${hash}.exe`);
}

export interface WindowsHelper {
  /** Its source in native/, e.g. "windows-audio.cs". */
  file: string;
  /** What the program is called, e.g. "varys-audio". */
  name: string;
  /** What it is, for the log: "the Windows audio helper". */
  what: string;
  /**
   * Libraries it uses beyond the compiler's own list, by their place in the .NET Framework
   * folder, e.g. "WPF\\UIAutomationClient.dll".
   */
  references?: readonly string[];
}

type Built = { ok: true; path: string } | { ok: false; reason: string };

/** Builds under way in this process, by the helper's path: the screen and the hands share one. */
const underWay = new Map<string, Promise<Built>>();

/**
 * Builds a helper the first time, and again whenever its source changes. Nothing is downloaded
 * and nothing needs signing. Returns its path, or why it can't. `signal` stops the build, for
 * every caller sharing it.
 */
export async function buildWindowsHelper(
  helper: WindowsHelper,
  binDir: string,
  log: (line: string) => void,
  compiler = findWindowsCompiler(),
  signal?: AbortSignal,
): Promise<Built> {
  const path = await windowsHelperPath(binDir, helper.file, helper.name);
  if (existsSync(path)) return { ok: true, path };
  const building = underWay.get(path) ?? compile(helper, path, binDir, log, compiler, signal);
  underWay.set(path, building);
  try {
    return await building;
  } finally {
    underWay.delete(path);
  }
}

async function compile(
  helper: WindowsHelper,
  path: string,
  binDir: string,
  log: (line: string) => void,
  compiler: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Built> {
  if (compiler === undefined) {
    return { ok: false, reason: "the C# compiler that comes with .NET Framework 4 is missing" };
  }
  log(`building ${helper.what} (once, a few seconds)…`);
  await mkdir(binDir, { recursive: true });
  // Its own name, so two Varys starting at once don't write into one file.
  const building = `${path}.${process.pid}.building.exe`;
  const references = (helper.references ?? []).map(
    (library) => `/reference:${join(dirname(compiler), library)}`,
  );
  try {
    await runProgram(
      compiler,
      [
        "/nologo",
        "/optimize+",
        "/target:exe",
        ...references,
        `/out:${building}`,
        windowsSource(helper.file),
      ],
      { timeout: 120_000, windowsHide: true, ...defined({ signal }) },
    );
    await rename(building, path);
    return { ok: true, path };
  } catch (error) {
    await rm(building, { force: true });
    const said = error instanceof ProgramError ? error.stdout.trim() || error.stderr.trim() : "";
    const detail = said || errorMessage(error);
    return { ok: false, reason: `building it failed: ${detail.split("\n").slice(0, 5).join(" ")}` };
  }
}
