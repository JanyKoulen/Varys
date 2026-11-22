import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errorMessage } from "../core/unknown.js";
import {
  type AudioBackend,
  type BackendDeps,
  type ComputerAudioSettings,
  defaultRun,
  defaultSpawn,
} from "./audio-backend.js";
import type { LocalAudioRoute } from "./call-audio.js";
import { parseDevicesLine } from "./helper-process.js";

// The computer's own microphone and speaker on Windows, through a small helper that the C#
// compiler built into Windows makes once, as the Mac's helper is made with Swift.

const run = promisify(execFile);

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
async function buildWindowsAudio(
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
    await run(
      compiler,
      ["/nologo", "/optimize+", "/target:exe", `/out:${building}`, windowsSourcePath()],
      { timeout: 120_000, windowsHide: true },
    );
    await rename(building, path);
    return { ok: true, path };
  } catch (error) {
    await rm(building, { force: true });
    const detail =
      (error as { stdout?: string }).stdout?.trim() ||
      (error as { stderr?: string }).stderr?.trim() ||
      errorMessage(error);
    return { ok: false, reason: `building it failed: ${detail.split("\n").slice(0, 5).join(" ")}` };
  }
}

/** Windows, through its helper. It has no echo cancelling of its own yet. */
export async function windowsBackend(
  settings: ComputerAudioSettings,
  binDir: string,
  log: (line: string) => void,
  deps: BackendDeps = {},
): Promise<AudioBackend | { reason: string }> {
  const built = await buildWindowsAudio(binDir, log);
  if (!built.ok) return { reason: built.reason };
  const start = deps.spawn ?? defaultSpawn;
  const command = deps.run ?? defaultRun;
  // A device picked in Varys, else the one config.json names, else Windows' default.
  let route: LocalAudioRoute = {};
  const args = () => {
    const microphone = route.microphone ?? settings.microphone;
    const speaker = route.speaker ?? settings.speaker;
    return [
      ...(microphone === undefined ? [] : ["--microphone", microphone]),
      ...(speaker === undefined ? [] : ["--speaker", speaker]),
    ];
  };
  return {
    label: "Windows audio",
    echoCancelling: settings.noEcho === true,
    start() {
      const helper = start(built.path, args());
      return { recorder: helper, player: helper };
    },
    async devices() {
      const listed = await command(built.path, ["--list"]).catch(() => ({ stdout: "" }));
      for (const line of listed.stdout.split("\n")) {
        const devices = parseDevicesLine(line.trim());
        if (devices !== undefined) return devices;
      }
      return [];
    },
    async reroute(next) {
      route = { ...next };
    },
  };
}
