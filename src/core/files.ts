import { randomBytes } from "node:crypto";
import { readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { access, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { errorCode } from "./unknown.js";

// Varys's own files hold the user's settings, keys, voice, face and chats. Each is written whole
// to a temporary file beside it and then renamed over it, so a crash or a second Varys never
// leaves half a file behind, and only the user can read it. The folder must already exist.
// A file that is a link, e.g. an agent's settings kept in a dotfiles folder, is written where it
// really is, so the link stays a link.

/** A temporary name beside `path`, unique to this process and this write. */
function temporaryFor(path: string): string {
  return `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
}

// On Windows a file that is open anywhere, even only to be read, can't be replaced: the rename
// fails with EPERM until the reader is done, a moment later. So it is tried again for a while.
const busyFor = 2000;

/**
 * Whether a rename failed only because the file is open elsewhere for now. A folder in the
 * file's place gives the same error, and never goes away.
 */
function busy(error: unknown, target: string): boolean {
  return (
    process.platform === "win32" &&
    ["EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "") &&
    statSync(target, { throwIfNoEntry: false })?.isDirectory() !== true
  );
}

/** Moves `temporary` over `target`, waiting while the target is open elsewhere. */
async function replace(temporary: string, target: string): Promise<void> {
  const until = Date.now() + busyFor;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      if (!busy(error, target) || Date.now() >= until) throw error;
      await sleep(wait);
    }
  }
}

/** {@link replace}, blocking the thread while it waits. */
function replaceSync(temporary: string, target: string): void {
  const until = Date.now() + busyFor;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      renameSync(temporary, target);
      return;
    } catch (error) {
      if (!busy(error, target) || Date.now() >= until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** Where `path` really is, following links; `path` itself while nothing is there yet. */
function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Replaces `path` with `contents` in one step, readable and writable by the user only. */
export async function writePrivateFile(
  path: string,
  contents: string | Uint8Array,
  /** Who may read it: the user only, unless it is the user's own file with a mode of its own. */
  mode = 0o600,
): Promise<void> {
  const target = await realpath(path).catch(() => path);
  const temporary = temporaryFor(target);
  try {
    const file = await open(temporary, "w", mode);
    try {
      await file.writeFile(contents);
      // On the disk before it takes the file's place: after a power cut some file systems
      // otherwise leave the renamed file empty.
      await file.sync();
    } finally {
      await file.close();
    }
    await replace(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** {@link writePrivateFile}, for the few places that can't wait, so without waiting for the disk. */
export function writePrivateFileSync(path: string, contents: string): void {
  const target = realTarget(path);
  const temporary = temporaryFor(target);
  try {
    writeFileSync(temporary, contents, { mode: 0o600 });
    replaceSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * A text file the user may have edited by hand, e.g. config.json, without the byte order mark
 * some Windows editors put first (PowerShell 5's UTF-8, Notepad's "UTF-8 with BOM"), which
 * `JSON.parse` refuses.
 */
export async function readEditedFile(path: string): Promise<string> {
  return (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
}

/** Whether something is at `path` that this process can see. */
export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes the files in `dir` named `prefix…suffix` whose names sort before `cutoff`: with a date
 * in the name, e.g. `trace-2026-11-15.log`, the ones older than the cutoff's date.
 */
export function removeFilesBefore(
  dir: string,
  { prefix, suffix }: { prefix: string; suffix: string },
  cutoff: string,
): void {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(prefix) && name.endsWith(suffix) && name < cutoff) {
      rmSync(join(dir, name), { force: true });
    }
  }
}
