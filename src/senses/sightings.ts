import type { FrameSource } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { frameDistance, motionLevel } from "../vision/key-frames.js";
import { type Pictures, sharedPictures } from "../vision/pictures.js";

// "Tell me when the package is at the door": a wait for something described in words, which the
// local detector has no name for. Varys samples the place's camera every few seconds as a tiny
// thumbnail, which costs no tokens, and asks the user's agent about a frame only once the picture
// has changed since its last "no" and then settled. Home Assistant's LLM Vision runs a model on a
// snapshot each time motion triggers (https://github.com/valentinfrlch/ha-llmvision); here it is
// one yes or no, only about a picture unlike the last one that wasn't it.

/** A wait that looks for something, as the sightings need it. */
export interface Sighting {
  id: string;
  event: string;
  /** What it looks for, e.g. "a package by the front door". */
  see: string;
  /** The place whose camera it looks through. */
  place: string;
}

export interface SightingsParts {
  /** The waits that look for something now. */
  wanted: () => readonly Sighting[];
  /** A place's camera, by the place's id. */
  frames: FrameSource;
  /** Whether the place's camera shows `see` now; rejects with why when it couldn't tell. */
  judge: (see: string, place: string) => Promise<boolean>;
  /** The agent said yes: the wait fires. */
  seen: (sighting: Sighting) => void;
  /**
   * The wait stops looking, once: it asked as often as it may without a yes, or its questions
   * kept failing, with `failing` the last failure's reason, e.g. the agent isn't logged in.
   */
  gaveUp: (sighting: Sighting, failing?: string) => void;
  nameOf: (place: string) => string;
  log: (line: string) => void;
  /** Each question and its answer, for the trace. */
  trace: (line: string) => void;
  now: () => number;
  /** Where frames are decoded; by default a thread of their own, away from Varys's voice. */
  pictures?: Pictures;
}

export interface Sightings {
  /** Samples each place a wait looks in, and asks about the ones whose picture changed. */
  look(): Promise<void>;
}

/** How often the cameras are sampled while a wait looks for something. */
export const sightSampleMs = 5_000;
/** The least time between two questions of one wait. */
const firstGapMs = 30_000;
/**
 * Each "no" or failed question in a row doubles the time to the next question, up to this: a
 * scene that keeps changing, such as a street, or an agent that can't answer, costs a few
 * questions an hour instead of two a minute.
 */
const longestGapMs = 5 * 60_000;
/** Questions one wait asks at most, even over a whole day. */
export const maxSightChecks = 200;
/** Failed questions in a row after which a wait stops looking: about an hour of failing. */
export const maxSightFailures = 15;
/**
 * A thumbnail pixel (about 20 x 20 of a phone's frame) this much lighter or darker has changed;
 * the camera's noise stays under it. Thumbnails have their average taken out, so a camera
 * adjusting its exposure changes none.
 */
const pixelChange = 16;
/** This many changed pixels is something new in view, such as a box left by a door. */
const newPixels = 3;

/** Whether `after` shows something `before` didn't, rather than the same picture again. */
export function pictureChanged(before: Float32Array, after: Float32Array): boolean {
  let changed = 0;
  for (let index = 0; index < after.length; index += 1) {
    if (Math.abs((after[index] ?? 0) - (before[index] ?? 0)) >= pixelChange) {
      changed += 1;
      if (changed >= newPixels) return true;
    }
  }
  return false;
}

interface State {
  /** Questions asked so far. */
  checks: number;
  /** Questions in a row that didn't see it: a "no", or one the agent couldn't answer. */
  misses: number;
  /** Failed questions in a row. */
  failures: number;
  askedAt: number;
  /** The picture of the last "no": the same picture again isn't asked about. */
  refused?: Float32Array;
  asking: boolean;
}

export function createSightings(parts: SightingsParts): Sightings {
  const thumbnails = parts.pictures ?? sharedPictures();
  const states = new Map<string, State>();
  /** Each place's last sample, to tell a picture that settled from one still moving. */
  const lastSample = new Map<string, Float32Array>();
  let sampling = false;

  const gapAfter = (misses: number) =>
    Math.min(firstGapMs * 2 ** Math.max(0, misses - 1), longestGapMs);

  /** Whether the wait asks about this picture now. Its first look asks whatever it shows. */
  function due(state: State, picture: Float32Array, settled: boolean): boolean {
    if (state.asking || state.checks >= maxSightChecks) return false;
    if (state.checks === 0) return true;
    if (!settled || parts.now() - state.askedAt < gapAfter(state.misses)) return false;
    return state.refused === undefined || pictureChanged(state.refused, picture);
  }

  async function ask(sighting: Sighting, state: State, picture: Float32Array): Promise<void> {
    const where = parts.nameOf(sighting.place);
    const stillWanted = () => parts.wanted().some((each) => each.id === sighting.id);
    let failing: string | undefined;
    try {
      const yes = await parts.judge(sighting.see, sighting.place);
      parts.trace(`looked in ${where} for ${sighting.see}: ${yes ? "yes" : "no"}`);
      state.failures = 0;
      if (yes) {
        states.delete(sighting.id);
        // Called off while the agent looked: nothing to fire.
        if (stillWanted()) parts.seen(sighting);
        return;
      }
      state.refused = picture;
    } catch (error) {
      failing = errorMessage(error);
      const line = `couldn't tell whether ${where} shows ${sighting.see}: ${failing}`;
      // Said once, not every time it fails again.
      if (state.failures > 0) parts.trace(line);
      else parts.log(line);
      state.failures += 1;
    } finally {
      state.asking = false;
    }
    // Asking again soon about a picture the agent couldn't answer for costs as much as a no.
    state.misses += 1;
    if (!stillWanted()) return;
    if (state.failures >= maxSightFailures) {
      parts.log(
        `stopped looking for ${sighting.see} in ${where}: couldn't ask ${maxSightFailures} times in a row`,
      );
      parts.gaveUp(sighting, failing);
    } else if (state.checks >= maxSightChecks) {
      parts.log(
        `stopped looking for ${sighting.see} in ${where}: asked ${maxSightChecks} times without seeing it`,
      );
      parts.gaveUp(sighting);
    }
  }

  return {
    async look() {
      if (sampling) return;
      sampling = true;
      const asking: Promise<void>[] = [];
      try {
        const wanted = parts.wanted();
        for (const id of states.keys()) {
          if (!wanted.some((sighting) => sighting.id === id)) states.delete(id);
        }
        for (const place of new Set(wanted.map((sighting) => sighting.place))) {
          let picture: Float32Array;
          try {
            picture = (await thumbnails.look(await parts.frames.latestFrame(place))).thumb;
          } catch {
            // The camera is off or hasn't sent a frame: the next sample tries again.
            lastSample.delete(place);
            continue;
          }
          const before = lastSample.get(place);
          lastSample.set(place, picture);
          const settled = before !== undefined && motionLevel(frameDistance(before, picture)) === 0;
          for (const sighting of wanted) {
            if (sighting.place !== place) continue;
            const state = states.get(sighting.id) ?? {
              checks: 0,
              misses: 0,
              failures: 0,
              askedAt: 0,
              asking: false,
            };
            states.set(sighting.id, state);
            if (!due(state, picture, settled)) continue;
            state.asking = true;
            state.checks += 1;
            state.askedAt = parts.now();
            asking.push(ask(sighting, state, picture));
          }
        }
        for (const place of lastSample.keys()) {
          if (!wanted.some((sighting) => sighting.place === place)) lastSample.delete(place);
        }
      } finally {
        sampling = false;
      }
      await Promise.all(asking);
    },
  };
}
