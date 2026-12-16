import { createHash } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defined } from "../core/defined.js";
import { ProgramError, runProgram } from "../core/run.js";
import { errorMessage } from "../core/unknown.js";

// Building Varys's small Swift programs on a Mac: the audio helper (mac-audio.ts) and the camera
// helper (webcam.ts). Each is built from its source in native/ with the Mac's own Swift compiler,
// the first time and again whenever its source changes, so Varys ships no binaries.

/** A helper's source in native/, e.g. "mac-camera.swift". */
function swiftSource(file: string): string {
  return fileURLToPath(new URL(`../../native/${file}`, import.meta.url));
}

/** Where a helper built from this source goes, named by the source's hash: `varys-camera-<hash>`. */
export async function swiftHelperPath(binDir: string, file: string, name: string): Promise<string> {
  const source = await readFile(swiftSource(file));
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  return join(binDir, `${name}-${hash}`);
}

/** Why the Swift compiler can't be used here, or undefined when it can. */
export async function swiftCompilerMissing(): Promise<string | undefined> {
  try {
    await runProgram("xcrun", ["--find", "swiftc"]);
    return undefined;
  } catch {
    return "the Swift compiler is missing; install it with `xcode-select --install`";
  }
}

/**
 * Compiles a helper to `path`, with `plist` as its Info.plist: a command line program needs one
 * to be allowed the microphone or the camera. Returns why it failed, if it did, or was stopped
 * by `signal`.
 */
export async function compileSwift(
  file: string,
  plist: string,
  path: string,
  flags: readonly string[] = [],
  signal?: AbortSignal,
): Promise<string | undefined> {
  // Its own name, so a setup and a start building at once don't write into one file.
  const building = `${path}.${process.pid}.building`;
  try {
    await runProgram(
      "xcrun",
      [
        "swiftc",
        "-O",
        ...flags,
        swiftSource(file),
        "-o",
        building,
        "-Xlinker",
        "-sectcreate",
        "-Xlinker",
        "__TEXT",
        "-Xlinker",
        "__info_plist",
        "-Xlinker",
        plist,
      ],
      { timeout: 300_000, ...defined({ signal }) },
    );
    await rename(building, path);
    return undefined;
  } catch (error) {
    await rm(building, { force: true });
    const stderr = error instanceof ProgramError ? error.stderr.trim() : "";
    const detail = stderr || errorMessage(error);
    return detail.split("\n").slice(0, 5).join(" ");
  }
}
