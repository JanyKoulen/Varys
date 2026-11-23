import { createHash } from "node:crypto";
import type { FrameSource, JpegBytes, PersonDetection, PersonDetector } from "../core/providers.js";
import type { PresenceConfig } from "./config.js";
import { createPresenceTracker, type PresenceEvent, type PresenceOptions } from "./presence.js";

// Checks each camera for people on a timer and turns what the detector sees into `person_entered`
// and `person_left` events (presence.ts decides when someone really came or went). A frame that is
// the same as the last one is skipped, and someone who stays in view is checked less often.

/**
 * Someone already in view is checked once a second: they count as gone only after the room
 * has looked empty for seconds (`leaveAfterSeconds`), and the first check that misses them
 * goes back to the full rate.
 */
const presentIntervalMs = 1000;

export function presenceSettings(config: PresenceConfig): {
  intervalMs: number;
  presentIntervalMs: number;
  presence: PresenceOptions;
} {
  const intervalMs = Math.round(1000 / config.framesPerSecond);
  return {
    intervalMs,
    presentIntervalMs: Math.max(intervalMs, presentIntervalMs),
    presence: {
      enterFrames: config.enterFrames,
      leaveFrames: config.leaveFrames,
      leaveAfterMs: config.leaveAfterSeconds * 1000,
    },
  };
}

export interface PresenceMonitorOptions {
  detector: PersonDetector;
  frames: FrameSource;
  publish: (event: PresenceEvent) => void;
  /**
   * Called when a frame cannot be fetched or checked, including when a camera has not sent a
   * frame yet. The monitor keeps going.
   */
  onError: (deviceId: string, error: unknown) => void;
  /** Called with every new frame before it is checked, e.g. to watch the room's brightness. */
  onFrame?: (deviceId: string, frame: JpegBytes) => void;
  /** Called with every detector result, e.g. to show person scores while debugging. */
  onDetection?: (deviceId: string, detection: PersonDetection) => void;
  presence: PresenceOptions;
  /** Time between the start of two checks on the same camera. */
  intervalMs: number;
  /** The same, while someone is in view and the last check saw them; `intervalMs` unless given. */
  presentIntervalMs?: number;
  /** A camera that something watches closely now, e.g. a lesson, is checked at `intervalMs`. */
  closely?: (deviceId: string) => boolean;
  now?: () => number;
}

export interface PresenceMonitor {
  /** Starts checking a camera at the configured rate. */
  watch(deviceId: string): void;
  /** Stops checking a camera and forgets its presence state without emitting an event. */
  unwatch(deviceId: string): void;
  /** Runs a single check on a camera. */
  check(deviceId: string): Promise<void>;
  isPresent(deviceId: string): boolean;
  close(): void;
}

interface Loop {
  stopped: boolean;
  timer?: NodeJS.Timeout;
}

export function createPresenceMonitor(options: PresenceMonitorOptions): PresenceMonitor {
  const now = options.now ?? Date.now;
  const tracker = createPresenceTracker(options.presence);
  const loops = new Map<string, Loop>();
  // Only a digest is kept, so no frame outlives the check that used it.
  const lastDigest = new Map<string, string>();
  /** Cameras whose last check saw someone. */
  const seeing = new Set<string>();

  /** Time between the starts of two checks on a camera, slower while someone stays in view. */
  const intervalOf = (deviceId: string) =>
    seeing.has(deviceId) && tracker.isPresent(deviceId) && options.closely?.(deviceId) !== true
      ? (options.presentIntervalMs ?? options.intervalMs)
      : options.intervalMs;

  async function check(deviceId: string, active: () => boolean = () => true): Promise<void> {
    const frame = await options.frames.latestFrame(deviceId);
    if (!active()) return;
    const digest = createHash("sha256").update(frame).digest("hex");
    // The camera may send frames slower than we sample; the same frame twice is no new evidence.
    if (lastDigest.get(deviceId) === digest) return;
    lastDigest.set(deviceId, digest);
    options.onFrame?.(deviceId, frame);
    const detection = await options.detector.detect(frame, deviceId);
    if (!active()) return;
    if (detection.person) seeing.add(deviceId);
    else seeing.delete(deviceId);
    options.onDetection?.(deviceId, detection);
    const event = tracker.observe(deviceId, detection.person, now());
    if (event !== undefined) options.publish(event);
  }

  function schedule(deviceId: string, loop: Loop, delayMs: number): void {
    loop.timer = setTimeout(async () => {
      const startedAt = now();
      try {
        await check(deviceId, () => !loop.stopped);
      } catch (error) {
        if (!loop.stopped) options.onError(deviceId, error);
      }
      if (!loop.stopped) {
        schedule(deviceId, loop, Math.max(0, intervalOf(deviceId) - (now() - startedAt)));
      }
    }, delayMs);
  }

  function unwatch(deviceId: string): void {
    const loop = loops.get(deviceId);
    if (loop !== undefined) {
      loop.stopped = true;
      clearTimeout(loop.timer);
      loops.delete(deviceId);
    }
    lastDigest.delete(deviceId);
    seeing.delete(deviceId);
    tracker.forget(deviceId);
  }

  return {
    watch(deviceId) {
      if (loops.has(deviceId)) return;
      const loop: Loop = { stopped: false };
      loops.set(deviceId, loop);
      schedule(deviceId, loop, 0);
    },
    unwatch,
    check: (deviceId) => check(deviceId),
    isPresent: (deviceId) => tracker.isPresent(deviceId),
    close() {
      for (const deviceId of [...loops.keys()]) unwatch(deviceId);
    },
  };
}
