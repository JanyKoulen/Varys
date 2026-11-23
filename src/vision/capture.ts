import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FrameSource, JpegBytes } from "../core/providers.js";
import { errorCode } from "../core/unknown.js";
import type { LookConfig } from "./config.js";
import { decodeJpeg, encodeJpeg, fitWithin, resizeRgb } from "./image.js";

// Pictures handed to agents. A routine run gets the latest camera frame as a file in its working
// folder, removed when the run ends; `varys look` and `varys watch` leave pictures for an agent to
// read, which are cleaned up after a while because they show the home.

/** Folder inside the agent working folder that holds frames for the current run. */
export const framesFolder = "varys-frames";

/** A frame handed to a routine run. Cloud vision providers will add their own variants. */
interface FileFrame {
  kind: "file";
  path: string;
  /** Path relative to the agent working folder, for the prompt. */
  relativePath: string;
  width: number;
  height: number;
}

export type AttachedFrame = FileFrame;

export interface AttachOptions {
  frames: FrameSource;
  deviceId: string;
  /** The agent's working folder for this run. */
  workDir: string;
}

/**
 * Re-encodes a frame no larger than `maxSize` on its longest side. Re-encoding also drops any
 * metadata the camera may have embedded.
 */
export function downscaleJpeg(
  frame: JpegBytes,
  maxSize: number,
  quality: number,
): { jpeg: Uint8Array; width: number; height: number } {
  const image = decodeJpeg(frame);
  const size = fitWithin(image.width, image.height, maxSize, maxSize);
  const resized = resizeRgb(image, size.width, size.height);
  return { jpeg: encodeJpeg(resized, quality), ...size };
}

async function saveFrame(config: LookConfig, options: AttachOptions): Promise<FileFrame> {
  const frame = await options.frames.latestFrame(options.deviceId);
  const { jpeg, width, height } = downscaleJpeg(frame, config.maxSize, config.quality);
  const dir = join(options.workDir, framesFolder);
  const name = `frame-${randomUUID()}.jpg`;
  const path = join(dir, name);
  for (let attempt = 1; ; attempt++) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path, jpeg, { mode: 0o600, flag: "wx" });
      break;
    } catch (error) {
      // Another run that ended just now removed the folder while it was empty.
      if (errorCode(error) !== "ENOENT" || attempt >= 3) throw error;
    }
  }
  return { kind: "file", path, relativePath: `${framesFolder}/${name}`, width, height };
}

async function removeFile(frame: FileFrame, workDir: string): Promise<void> {
  await rm(frame.path, { force: true });
  try {
    await rmdir(join(workDir, framesFolder));
  } catch (error) {
    const code = errorCode(error);
    // Another run may still have a frame in the folder.
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw error;
  }
}

/** Attaches the latest frame for one routine run. Call `release` when the run ends. */
export async function attachFrame(
  config: LookConfig,
  options: AttachOptions,
): Promise<{ frame: AttachedFrame; release: () => Promise<void> }> {
  switch (config.provider) {
    case "agent": {
      const frame = await saveFrame(config, options);
      return { frame, release: () => removeFile(frame, options.workDir) };
    }
  }
}

/** Runs `run` with a frame attached and always removes the frame afterwards. */
export async function withAttachedFrame<T>(
  config: LookConfig,
  options: AttachOptions,
  run: (frame: AttachedFrame) => Promise<T>,
): Promise<T> {
  const { frame, release } = await attachFrame(config, options);
  try {
    return await run(frame);
  } finally {
    await release();
  }
}

/** Deletes frames left behind by a run that was interrupted, e.g. by a crash. */
export async function removeLeftoverFrames(workDir: string): Promise<number> {
  const dir = join(workDir, framesFolder);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return 0;
    throw error;
  }
  await rm(dir, { recursive: true, force: true });
  return entries.length;
}

/** How long a picture an agent took with `varys look` or `varys watch` is kept for it to read. */
const pictureKeepMs = 60 * 60_000;

/**
 * Deletes the pictures in `dir` older than `keepMs`: those `varys look` and `varys watch` save
 * for an agent to read, and any a crashed routine run left. They show the home, so they don't
 * pile up. Resolves with how many went.
 */
export async function removeOldPictures(
  dir: string,
  now: number = Date.now(),
  keepMs: number = pictureKeepMs,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".jpg")) continue;
    const path = join(dir, name);
    try {
      if (now - (await stat(path)).mtimeMs < keepMs) continue;
      await rm(path, { force: true });
      removed++;
    } catch {
      // Gone already, or not Varys's to remove.
    }
  }
  return removed;
}
