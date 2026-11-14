import type { CustomEvent } from "../core/events.js";
import { type ObjectChange, objectEventName, objectSighting } from "../core/objects.js";
import type { SeenObject } from "../core/providers.js";

// Which everyday things each camera has in view, such as a cat, a car or a cup, from the
// detector's results frame by frame. A single frame is not trusted: like Frigate, a thing
// counts once the median of its last few frames says so, so one stray frame neither brings a
// cat in nor takes it away. It is gone only when no frame has shown one for a while, as with
// people, so someone walking past a parked car doesn't make the car leave and come back.

export interface ObjectTrackerOptions {
  /** The score a thing needs in a frame to count as seen there. */
  threshold: number;
  /** How long no frame may show a thing before it counts as gone. */
  goneAfterMs: number;
  /** How many of the latest frames the median is taken over. Defaults to 5. */
  frames?: number;
}

/** A thing came into view, more of it did, or the last of it left. */
export interface ObjectSeenChange {
  name: string;
  change: ObjectChange;
  /** How many are in view now; 0 when gone. */
  count: number;
  /** How sure the frame that decided it was, between 0 and 1; 0 when gone. */
  score: number;
}

export interface ThingInView {
  name: string;
  count: number;
  /** Milliseconds since the epoch. */
  since: number;
}

export interface ObjectTracker {
  /**
   * Takes one frame's things and returns what changed. What is in view in a camera's first
   * frames was already there, so it changes nothing.
   */
  observe(deviceId: string, objects: readonly SeenObject[], now: number): ObjectSeenChange[];
  /** What a camera has in view, longest there first. */
  inView(deviceId: string): ThingInView[];
  /** Drops a camera that went away, without saying anything left. */
  forget(deviceId: string): void;
}

interface Thing {
  /** How many were in each of the latest frames, newest last. */
  counts: number[];
  /** The settled count after each frame lately, to tell a new one from one briefly hidden. */
  settled: { at: number; count: number }[];
  inView: boolean;
  since: number;
  lastSeenAt: number;
}

interface Camera {
  frames: number;
  things: Map<string, Thing>;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

export function createObjectTracker(options: ObjectTrackerOptions): ObjectTracker {
  const window = options.frames ?? 5;
  const cameras = new Map<string, Camera>();

  return {
    observe(deviceId, objects, now) {
      let camera = cameras.get(deviceId);
      if (camera === undefined) {
        camera = { frames: 0, things: new Map() };
        cameras.set(deviceId, camera);
      }
      camera.frames += 1;
      const settling = camera.frames < window;
      const firstSettled = camera.frames === window;

      const frame = new Map<string, { count: number; score: number }>();
      for (const { name, scores } of objects) {
        const sure = scores.filter((score) => score >= options.threshold);
        if (sure.length > 0) frame.set(name, { count: sure.length, score: Math.max(...sure) });
      }

      const changes: ObjectSeenChange[] = [];
      for (const name of new Set([...camera.things.keys(), ...frame.keys()])) {
        let thing = camera.things.get(name);
        if (thing === undefined) {
          // It wasn't in the frames before this one.
          const before = Math.min(camera.frames - 1, window - 1);
          thing = {
            counts: new Array<number>(before).fill(0),
            settled: [],
            inView: false,
            since: now,
            lastSeenAt: Number.NEGATIVE_INFINITY,
          };
          camera.things.set(name, thing);
        }
        const seen = frame.get(name);
        thing.counts = [...thing.counts, seen?.count ?? 0].slice(-window);
        if (seen !== undefined) thing.lastSeenAt = now;
        if (settling) continue;

        const count = median(thing.counts);
        thing.settled = thing.settled.filter((each) => now - each.at < options.goneAfterMs);
        // More than lately: one coming back after being hidden a moment isn't new.
        const lately = Math.max(thing.inView ? 1 : 0, ...thing.settled.map((each) => each.count));
        if (count > lately) {
          if (!thing.inView) {
            thing.inView = true;
            thing.since = now;
          }
          // A frame without it can't raise the median, so this frame saw it.
          if (!firstSettled) {
            changes.push({ name, change: "appeared", count, score: seen?.score ?? 0 });
          }
        }
        thing.settled.push({ at: now, count });

        if (thing.inView && now - thing.lastSeenAt >= options.goneAfterMs) {
          thing.inView = false;
          changes.push({ name, change: "gone", count: 0, score: 0 });
        }
        if (!thing.inView && thing.counts.every((each) => each === 0)) {
          camera.things.delete(name);
        }
      }
      return changes;
    },

    inView(deviceId) {
      const camera = cameras.get(deviceId);
      if (camera === undefined) return [];
      return [...camera.things.entries()]
        .filter(([, thing]) => thing.inView)
        .map(([name, thing]) => ({
          name,
          count: Math.max(1, ...thing.settled.map((each) => each.count)),
          since: thing.since,
        }))
        .sort((left, right) => left.since - right.since);
    },

    forget(deviceId) {
      cameras.delete(deviceId);
    },
  };
}

/**
 * The event a change is, e.g. `cat_appeared` with "1 in view, 82% sure", for routines and
 * waits to pick up by name.
 */
export function objectChangeEvent(
  change: ObjectSeenChange,
  deviceId: string,
  at: number,
): CustomEvent {
  return {
    type: "custom",
    name: objectEventName(change.name, change.change),
    source: "camera",
    deviceId,
    ...(change.change === "appeared" ? { data: objectSighting(change.count, change.score) } : {}),
    at: new Date(at).toISOString(),
  };
}
