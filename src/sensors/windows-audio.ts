import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProgramError, runProgram } from "../core/run.js";
import { errorMessage } from "../core/unknown.js";
import {
  type AudioBackend,
  type BackendDeps,
  type ComputerAudioSettings,
  defaultSpawn,
  EXIT_NO_DEVICE,
} from "./audio-backend.js";
import { eachLine } from "./helper-process.js";

// The computer's own microphone and speaker on Windows, through a small helper that the C#
// compiler built into Windows makes once, as the Mac's helper is made with Swift.

function windowsSourcePath(): string {
  return fileURLToPath(new URL("../../native/windows-audio.cs", import.meta.url));
}

/** The C# compiler that ships with Windows, as part of .NET Framework 4. */
function findWindowsCompiler(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const windows = env.SystemRoot ?? env.windir ?? env.WINDIR ?? "C:\\Windows";
  for (const folder of ["Framework64", "Framework"]) {
    const path = join(windows, "Microsoft.NET", folder, "v4.0.30319", "csc.exe");
    if (existsSync(path)) return path;
  }
  return undefined;
}

/**
 * Builds the Windows helper with the C# compiler built into Windows the first time, and again
 * whenever its source changes. Nothing is downloaded and nothing needs signing. Returns its
 * path, or why it can't.
 */
export async function buildWindowsAudio(
  binDir: string,
  log: (line: string) => void,
  compiler = findWindowsCompiler(),
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const source = await readFile(windowsSourcePath());
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const path = join(binDir, `varys-audio-${hash}.exe`);
  if (existsSync(path)) return { ok: true, path };
  if (compiler === undefined) {
    return { ok: false, reason: "the C# compiler that comes with .NET Framework 4 is missing" };
  }
  log("building the Windows audio helper (once, a few seconds)…");
  await mkdir(binDir, { recursive: true });
  const building = join(binDir, `varys-audio-${hash}.building.exe`);
  try {
    await runProgram(
      compiler,
      ["/nologo", "/optimize+", "/target:exe", `/out:${building}`, windowsSourcePath()],
      { timeout: 120_000, windowsHide: true },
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

/** The helper's exit code when Windows' echo canceller stopped working. */
const EXIT_ECHO_STOPPED = 3;

/**
 * Windows, through its helper. On Windows' default microphone and speaker it records through
 * Windows' own echo canceller, so the user can talk over Varys. When the canceller doesn't
 * start, or stops, the helper records without it, and Varys doesn't listen while it talks.
 */
export async function windowsBackend(
  settings: ComputerAudioSettings,
  binDir: string,
  log: (line: string) => void,
  deps: BackendDeps = {},
): Promise<AudioBackend | { reason: string }> {
  const built = await buildWindowsAudio(binDir, log);
  if (!built.ok) return { reason: built.reason };
  const start = deps.spawn ?? defaultSpawn;
  // The ones config.json names, else Windows' default ones, which it follows as they change.
  const args = [
    ...(settings.microphone === undefined ? [] : ["--microphone", settings.microphone]),
    ...(settings.speaker === undefined ? [] : ["--speaker", settings.speaker]),
  ];
  // The canceller works on the default devices only, and headphones need none.
  let cancelEcho = args.length === 0 && settings.noEcho !== true;
  /** Whether the running helper cancels echo; unknown until it is ready. */
  let cancelling: boolean | undefined;
  const withoutEcho = () => {
    if (!cancelEcho) return;
    cancelEcho = false;
    log(
      "Computer audio goes on without echo cancelling, so Varys doesn't listen while it talks; " +
        'with headphones, "computerAudio": { "noEcho": true } lets you talk over it',
    );
  };
  return {
    label: cancelEcho ? "Windows audio with Windows' echo cancelling" : "Windows audio",
    get echoCancelling() {
      return settings.noEcho === true || (cancelEcho && cancelling !== false);
    },
    start() {
      const asked = cancelEcho;
      cancelling = undefined;
      const helper = start(built.path, asked ? [...args, "--echo-cancelling"] : args);
      eachLine(helper.stderr, (line) => {
        if (line === "ready with echo cancelling") cancelling = true;
        if (line !== "ready") return;
        cancelling = false;
        // It said why it couldn't start the canceller just before.
        if (asked) withoutEcho();
      });
      helper.once("exit", (code: number | null) => {
        // The canceller stopped working, or the helper died starting it: the next start goes
        // without it.
        const diedStarting =
          cancelling === undefined && code !== null && code !== 0 && code !== EXIT_NO_DEVICE;
        if (asked && (code === EXIT_ECHO_STOPPED || diedStarting)) withoutEcho();
      });
      return { recorder: helper, player: helper };
    },
  };
}
