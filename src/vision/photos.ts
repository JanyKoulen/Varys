import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FrameSource, JpegBytes, Photo } from "../core/providers.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import { jpegSize } from "../sensors/jpeg-size.js";
import { sharedPictures } from "./pictures.js";

// A photo the user asked for ("take a picture and send it to my sister"): one full-quality still
// from the camera, saved as a file where the user keeps pictures, so an agent can send or attach
// it as it is. A device that can't take one gives its live frame instead, saved the same way.

/** A photo Varys took and saved. */
export interface SavedPhoto {
  path: string;
  width: number;
  height: number;
  /** A smaller copy to look at. */
  preview: JpegBytes;
  /** Why the camera's live frame was saved rather than a full-quality photo; unset for a photo. */
  instead?: string;
}

export interface PhotoOptions {
  frames: FrameSource;
  /** The camera's device id, or a place's. */
  camera: string;
  /** Where photos are kept, e.g. ~/Pictures/Varys. */
  folder: string;
  now?: () => Date;
  log?: (line: string) => void;
}

/** A preview larger than this is made smaller, so a model isn't shown a whole 4K frame. */
const PREVIEW_MAX_SIDE = 1600;
const PREVIEW_SIDE = 1024;
const PREVIEW_QUALITY = 80;

const two = (value: number) => String(value).padStart(2, "0");

/** "2026-11-12_19-57-16": sorts by time, and has no spaces or colons to trip up a shell or Finder. */
export function photoName(at: Date): string {
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${day}_${two(at.getHours())}-${two(at.getMinutes())}-${two(at.getSeconds())}`;
}

async function save(folder: string, jpeg: JpegBytes, at: Date): Promise<string> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const name = photoName(at);
  for (let count = 1; ; count++) {
    const path = join(folder, count === 1 ? `${name}.jpg` : `${name}_${count}.jpg`);
    try {
      await writeFile(path, jpeg, { mode: 0o600, flag: "wx" });
      return path;
    } catch (error) {
      // Two photos in the same second.
      if (errorCode(error) !== "EEXIST" || count >= 99) throw error;
    }
  }
}

async function previewOf(preview: JpegBytes): Promise<JpegBytes> {
  const size = jpegSize(preview);
  if (size === undefined || Math.max(size.width, size.height) <= PREVIEW_MAX_SIDE) return preview;
  try {
    return (await sharedPictures().shrink(preview, PREVIEW_SIDE, PREVIEW_QUALITY)).jpeg;
  } catch {
    return preview;
  }
}

/**
 * Has the camera take one full-quality photo and saves it in `folder`. Falls back to the
 * camera's newest frame when it can't take one, and says so in `instead`.
 */
export async function takePhoto(options: PhotoOptions): Promise<SavedPhoto> {
  let photo: Photo | undefined;
  let instead: string | undefined;
  try {
    photo = await options.frames.takePhoto?.(options.camera);
    if (photo === undefined) {
      instead = "This camera only sends small live frames, so this is its live picture.";
    }
  } catch (error) {
    options.log?.(`could not take a photo: ${errorMessage(error)}`);
    instead = `The camera couldn't take a full-quality photo (${errorMessage(error)}), so this is its live picture.`;
  }
  if (photo === undefined) {
    const frame = await options.frames.latestFrame(options.camera);
    photo = { jpeg: frame, preview: frame };
  }
  const size = jpegSize(photo.jpeg) ?? { width: 0, height: 0 };
  const path = await save(options.folder, photo.jpeg, (options.now ?? (() => new Date()))());
  return {
    path,
    ...size,
    preview: await previewOf(photo.preview),
    instead,
  };
}

/** A sharp still is cut to this on its long side: enough to read a letter, small enough to show. */
const STILL_SIDE = 1600;
const STILL_QUALITY = 85;

/**
 * One full-quality still to look at now, for small text such as a letter held up to the camera:
 * shown, never saved. A camera that can't take one gives its live frame, and `note` says so.
 */
export async function takeStill(
  frames: FrameSource,
  camera: string,
  log?: (line: string) => void,
): Promise<{ jpeg: JpegBytes; note?: string }> {
  let photo: Photo | undefined;
  let why = "it only sends small live frames";
  try {
    photo = await frames.takePhoto?.(camera);
  } catch (error) {
    log?.(`could not take a still: ${errorMessage(error)}`);
    why = `it couldn't take a sharp one (${errorMessage(error)})`;
  }
  if (photo === undefined) {
    return {
      jpeg: await frames.latestFrame(camera),
      note: `This is the camera's live picture: ${why}.`,
    };
  }
  const size = jpegSize(photo.jpeg);
  if (size === undefined || Math.max(size.width, size.height) <= STILL_SIDE) {
    return { jpeg: photo.jpeg };
  }
  try {
    return { jpeg: (await sharedPictures().shrink(photo.jpeg, STILL_SIDE, STILL_QUALITY)).jpeg };
  } catch {
    return { jpeg: await previewOf(photo.preview) };
  }
}
