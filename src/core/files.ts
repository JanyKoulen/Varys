import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { access, rename, rm, writeFile } from "node:fs/promises";

// Varys's own files hold the user's settings, keys, voice, face and chats. Each is written whole
// to a temporary file beside it and then renamed over it, so a crash or a second Varys never
// leaves half a file behind, and only the user can read it. The folder must already exist.

/** A temporary name beside `path`, unique to this process and this write. */
function temporaryFor(path: string): string {
  return `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
}

/** Replaces `path` with `contents` in one step, readable and writable by the user only. */
export async function writePrivateFile(path: string, contents: string | Uint8Array): Promise<void> {
  const temporary = temporaryFor(path);
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** {@link writePrivateFile}, for the few places that can't wait. */
export function writePrivateFileSync(path: string, contents: string): void {
  const temporary = temporaryFor(path);
  try {
    writeFileSync(temporary, contents, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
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
