import type { CustomEvent } from "../core/events.js";
import type { JpegBytes } from "../core/providers.js";
import { decodeJpeg, type RgbImage } from "./image.js";

export interface LightWatcherOptions {
  publish: (event: CustomEvent) => void;
  /** Time between two brightness checks on the same camera; frames in between are skipped. */
  checkEveryMs?: number;
  /** After lights_on, the same camera stays quiet this long, so flicker isn't many events. */
  cooldownMs?: number;
  now?: () => number;
}

export interface LightWatcher {
  /** Looks at one frame. Cheap to call for every frame: most are skipped. */
  check(deviceId: string, frame: JpegBytes): void;
  /** Like `check`, for a frame whose brightness was already measured, e.g. by the detector. */
  observe(deviceId: string, level: number): void;
  forget(deviceId: string): void;
}

/** How many past checks the jump is measured against, so a slow auto-exposure still counts. */
const recentChecks = 3;
/** Darker than this (0 to 255) counts as a dark room. */
const darkLevel = 60;
const minJump = 40;
const minRatio = 1.8;

/** Average brightness from 0 to 255, from a sample of about a thousand pixels. */
export function brightness(image: RgbImage): number {
  const pixels = image.width * image.height;
  const step = Math.max(1, Math.floor(pixels / 1024));
  let total = 0;
  let count = 0;
  for (let i = 0; i < pixels; i += step) {
    const r = image.data[i * 3] as number;
    const g = image.data[i * 3 + 1] as number;
    const b = image.data[i * 3 + 2] as number;
    total += 0.299 * r + 0.587 * g + 0.114 * b;
    count += 1;
  }
  return count === 0 ? 0 : total / count;
}

/** Whether going from `before` to `after` looks like a light being switched on in a dark room. */
export function lightsCameOn(before: number, after: number): boolean {
  return before <= darkLevel && after - before >= minJump && after >= before * minRatio;
}

/**
 * Publishes `lights_on` when a camera's picture jumps from dark to bright, checked locally
 * about once a second. Nothing leaves the computer and no frame is kept.
 */
export function createLightWatcher(options: LightWatcherOptions): LightWatcher {
  const now = options.now ?? Date.now;
  const checkEveryMs = options.checkEveryMs ?? 1000;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const cameras = new Map<string, { levels: number[]; checkedAt: number; firedAt?: number }>();

  const due = (deviceId: string, time: number) => {
    const camera = cameras.get(deviceId);
    return camera === undefined || time - camera.checkedAt >= checkEveryMs;
  };

  const observe = (deviceId: string, level: number, time: number) => {
    let camera = cameras.get(deviceId);
    if (camera === undefined) {
      camera = { levels: [], checkedAt: time };
      cameras.set(deviceId, camera);
    }
    camera.checkedAt = time;
    const before = camera.levels.length === 0 ? undefined : Math.min(...camera.levels);
    camera.levels = [...camera.levels, level].slice(-recentChecks);
    if (before === undefined || !lightsCameOn(before, level)) return;
    if (camera.firedAt !== undefined && time - camera.firedAt < cooldownMs) return;
    camera.firedAt = time;
    // Measure the next jump from the new light, not the dark before it.
    camera.levels = [level];
    options.publish({
      type: "custom",
      name: "lights_on",
      source: "camera",
      deviceId,
      at: new Date(time).toISOString(),
    });
  };

  return {
    check(deviceId, frame) {
      const time = now();
      if (!due(deviceId, time)) return;
      let level: number;
      try {
        level = brightness(decodeJpeg(frame, { maxMegapixels: 4 }));
      } catch {
        return;
      }
      observe(deviceId, level, time);
    },
    observe(deviceId, level) {
      const time = now();
      if (due(deviceId, time)) observe(deviceId, level, time);
    },
    forget(deviceId) {
      cameras.delete(deviceId);
    },
  };
}
