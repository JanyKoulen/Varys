import { createHash } from "node:crypto";
import type { Unsubscribe } from "../core/event-bus.js";
import type { FrameSource, JpegBytes, PersonDetection } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { screenPicture } from "../sensors/screen.js";
import type { PlaceState } from "../server/places.js";
import { frameDistance, motionLevel, pickKeyFrames, type Sample } from "../vision/key-frames.js";
import type { LookOptions } from "../vision/picture-host.js";
import { type Pictures, sharedPictures } from "../vision/pictures.js";
import { findRepetition } from "../vision/repetition.js";
import type { FacesInView } from "./faces-in-view.js";
import type { Sensed } from "./moment.js";

// Watching a place for a while and reporting back: how much moved and when, who was there,
// a movement that repeated, what was heard, and the few frames that differ most. Or watching
// this computer's screen while the user shows how they do a task: which app was in front when,
// and the few pictures of the screen that differ most. The agent reads a summary and a handful
// of pictures instead of every frame, and no tokens go by while Varys watches. Nothing seen or
// heard is kept once the answer is sent.

export interface ObservationParts {
  places: { list(): Pick<PlaceState, "id" | "name" | "using">[] };
  /** A place's camera, by the place's id. */
  frames: FrameSource;
  /** Whether a device is connected, and its camera and microphone are on. */
  sensorStatus?: (deviceId: string) => { camera: boolean; microphone: boolean } | undefined;
  /** Each check of a place's camera for a person, as the detector makes it. */
  detections?: (listener: (place: string, detection: PersonDetection) => void) => Unsubscribe;
  faces?: Pick<FacesInView, "boxes" | "ready">;
  /** What a place's microphone hears right now; undefined while the sound detector is off. */
  hearing?: (place: string) => string[] | undefined;
  /** What the senses noticed in a place since a time, such as a doorbell. */
  sensed?: (since: number, place: string) => Sensed[];
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** How often the camera is looked at; each new frame is taken. Defaults to 250 ms. */
  everyMs?: number;
  /** Pictures kept while watching, at most; beyond it every other one is let go. */
  maxKeptBytes?: number;
  /** This computer's screen; without it, Varys can't watch the screen. */
  screen?: ScreenParts;
  /** How often the screen is checked for a change. Defaults to a second. */
  screenEveryMs?: number;
  /** Where pictures are decoded; by default a thread of their own, away from Varys's voice. */
  pictures?: Pictures;
}

/** This computer's screen, for watching the user show how they do a task. */
export interface ScreenParts {
  /** A picture of the screen; undefined where Varys can't take one. Throws when it failed. */
  capture(): Promise<JpegBytes | undefined>;
  /** The name of the app in front, if Varys can tell. */
  frontApp(): Promise<string | undefined>;
  /** How long since the user last typed or moved the mouse, in milliseconds, if Varys can tell. */
  idleMs(): Promise<number | undefined>;
  /** Why Varys may not look at the screen, such as a switch that is off; undefined if it may. */
  refusal?(): Promise<string | undefined>;
}

export interface ObserveRequest {
  /** A place's id or name; the first place with a camera on when left out. */
  place?: string;
  /** Watch this computer's screen instead of a place. */
  screen?: boolean;
  seconds: number;
  /** How many key frames to send back, at most. */
  frames: number;
}

export interface KeyFrame {
  /** Milliseconds since the epoch. */
  at: number;
  jpeg: JpegBytes;
  /** When it was and what was going on, e.g. "0:31 (21:40:36): someone in view, still". */
  note: string;
}

export interface Observation {
  text: string;
  frames: KeyFrame[];
}

export interface Observer {
  /** Watches for the time asked, or until `signal` aborts, and says what happened. */
  observe(request: ObserveRequest, signal?: AbortSignal): Promise<Observation>;
  /** Something is being watched now. */
  active(): boolean;
  /**
   * Ends every watch now, e.g. because the user said they are done: each says what happened
   * so far, and why it ended. Resolves how many it ended.
   */
  end(reason: string): number;
  /**
   * Keeps what the user said with every watch going on, e.g. "these are this week's invoices"
   * while they show Varys a task, at the moment it was said. Resolves how many kept it.
   */
  note(words: string): number;
}

/** A watch going on: how to stop it, why it was ended early, and what the user said meanwhile. */
interface Watch {
  stop: AbortController;
  reason?: string;
  said: Said[];
}

/** Something the user said while being watched. */
export interface Said {
  at: number;
  words: string;
}

/** One look at the camera while watching. */
export interface Look extends Sample {
  jpeg?: JpegBytes;
  /** Whether the detector saw a person then; undefined when it hadn't checked lately. */
  person?: boolean;
  /** Faces in view then, and whether one was the user's. */
  faces: number;
  you: boolean;
  /** The app in front, when watching the screen. */
  app?: string;
}

/** What the microphone heard at one moment while watching. */
export interface Listen {
  at: number;
  /** Undefined while the sound detector is off. */
  labels: string[] | undefined;
}

const defaultEveryMs = 250;
/** The most of one thing said that is kept, and of everything said in one watch's summary. */
const maxSaidChars = 400;
const maxSaidTotal = 2000;
const defaultScreenEveryMs = 1000;
/**
 * The screen is pictured when the app in front changes, or the user typed or moved the mouse
 * since the last picture but no sooner than this after it, so typing a line takes one or two.
 */
const screenGapMs = 2000;
/** A picture at least this often, for what changes by itself, such as a page loading. */
const screenAtLeastMs = 10_000;
/**
 * A picture of this computer's own screen may be bigger than a camera's frames, up to a 6K
 * screen or two 4K ones side by side. One bigger than a screen picture should be, as on Wayland,
 * where grim keeps the screen's own size, is made that size before an agent gets it.
 */
const screenLook: LookOptions = {
  limits: { maxMegapixels: 24, maxMemoryMb: 512 },
  fit: { side: screenPicture.longSide, quality: screenPicture.quality },
};
const hearEveryMs = 1000;
/** A detector check older than this says nothing about the frame being looked at. */
const detectionFreshMs = 1500;
const defaultMaxKeptBytes = 32 * 1024 * 1024;
/** Movement shown as one digit per this long, the shortest that keeps it to 20 digits. */
const bucketChoicesMs = [1, 2, 5, 10, 15, 20, 30, 60, 120].map((seconds) => seconds * 1000);
const maxBuckets = 20;
/** Movement this long is worth saying that no repeat stood out in it. */
const minRepeatLookMs = 6000;

/** "1:05", for a time into the watch. */
export function offset(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** "21:40:36". */
function clockSeconds(at: number): string {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Lets go of every other kept picture, keeping the first; resolves with the bytes freed. */
export function thinPictures(looks: Look[]): number {
  let freed = 0;
  let keep = true;
  for (const look of looks) {
    if (look.jpeg === undefined) continue;
    if (!keep && look !== looks[0]) {
      freed += look.jpeg.length;
      delete look.jpeg;
    }
    keep = !keep;
  }
  return freed;
}

export function createObserver(parts: ObservationParts): Observer {
  const now = parts.now ?? Date.now;
  const sleep = parts.sleep ?? sleepFor;
  const everyMs = parts.everyMs ?? defaultEveryMs;
  const maxKeptBytes = parts.maxKeptBytes ?? defaultMaxKeptBytes;
  const thumbnails = parts.pictures ?? sharedPictures();
  const screenEveryMs = parts.screenEveryMs ?? defaultScreenEveryMs;

  const pickPlace = (name: string | undefined) => {
    const all = parts.places.list();
    if (all.length === 0) throw new Error("Varys has no places with devices yet.");
    if (name !== undefined) {
      const found = all.find(
        (place) => place.id === name || place.name.toLowerCase() === name.toLowerCase(),
      );
      if (found === undefined) {
        throw new Error(
          `There is no place called ${name}; there is ${all.map((place) => place.id).join(", ")}.`,
        );
      }
      return found;
    }
    const cameraOn = (place: (typeof all)[number]) =>
      place.using.camera !== undefined &&
      parts.sensorStatus?.(place.using.camera.id)?.camera !== false;
    return all.find(cameraOn) ?? (all[0] as (typeof all)[number]);
  };

  /** The watches going on, each with why it was ended early, once it was. */
  const running = new Set<Watch>();
  const startWatch = (): Watch => {
    const watch: Watch = { stop: new AbortController(), said: [] };
    running.add(watch);
    return watch;
  };

  /**
   * Watches the screen: a picture whenever it may have changed, and which app is in front, until
   * the time is up or the watch is ended. The first picture says whether Varys can see it at all.
   */
  const watchScreen = async (request: ObserveRequest, caller: AbortSignal) => {
    const screen = parts.screen;
    if (screen === undefined) throw new Error("Varys can't see this computer's screen.");
    const refusal = await screen.refusal?.();
    if (refusal !== undefined) throw new Error(refusal);
    const looks: Look[] = [];
    const fronts: Front[] = [];
    const start = now();
    const until = start + request.seconds * 1000;
    let lastDigest: string | undefined;
    let pictured = Number.NEGATIVE_INFINITY;
    let pictures = 0;
    let keptBytes = 0;
    const watch = startWatch();
    const signal = AbortSignal.any([caller, watch.stop.signal]);
    try {
      while (!signal.aborted && now() < until) {
        const tick = now();
        const [app, idle] = await Promise.all([
          screen.frontApp().catch(() => undefined),
          screen.idleMs().catch(() => undefined),
        ]);
        const switched = app !== undefined && app !== fronts.at(-1)?.app;
        if (switched) fronts.push({ at: tick, app });
        const since = tick - pictured;
        const touched = idle === undefined || idle < since;
        if (switched || since >= screenAtLeastMs || (touched && since >= screenGapMs)) {
          pictured = tick;
          let jpeg: JpegBytes | undefined;
          try {
            jpeg = await screen.capture();
          } catch (error) {
            // The first picture says whether Varys can see the screen; a later one may just fail.
            if (looks.length === 0) throw error;
          }
          if (jpeg === undefined && looks.length === 0) {
            throw new Error("Varys can't take a picture of the screen on this computer.");
          }
          const digest =
            jpeg === undefined ? undefined : createHash("sha1").update(jpeg).digest("hex");
          const previous = looks.at(-1);
          const shown = { faces: 0, you: false, ...(app === undefined ? {} : { app }) };
          if (jpeg !== undefined && digest !== lastDigest) {
            try {
              const { thumb, smaller } = await thumbnails.look(jpeg, screenLook);
              const kept = smaller ?? jpeg;
              lastDigest = digest;
              pictures += 1;
              looks.push({
                at: tick,
                thumb,
                jpeg: kept,
                ...(previous === undefined ? {} : { motion: frameDistance(previous.thumb, thumb) }),
                ...shown,
              });
              keptBytes += kept.length;
              if (keptBytes > maxKeptBytes) keptBytes -= thinPictures(looks);
            } catch (error) {
              // The first picture says whether Varys can look at the screen; a later one that
              // doesn't decode is skipped, and the next one will do.
              if (looks.length === 0) {
                throw new Error(`Varys can't look at the screen: ${errorMessage(error)}.`);
              }
            }
          }
        }
        await sleep(Math.max(0, screenEveryMs - (now() - tick)), signal);
      }
    } finally {
      running.delete(watch);
    }
    return describeScreenWatch({
      start,
      end: now(),
      asked: request.seconds * 1000,
      frames: request.frames,
      looks,
      fronts,
      pictures,
      said: watch.said,
      endedBecause: watch.reason,
    });
  };

  return {
    active: () => running.size > 0,
    end(reason) {
      for (const watch of running) {
        watch.reason = reason;
        watch.stop.abort();
      }
      return running.size;
    },
    note(words) {
      const text = words.trim().slice(0, maxSaidChars);
      if (text === "") return 0;
      for (const watch of running) watch.said.push({ at: now(), words: text });
      return running.size;
    },
    async observe(request, caller = new AbortController().signal) {
      if (request.screen === true) return watchScreen(request, caller);
      const place = pickPlace(request.place);
      const camera = place.using.camera;
      const microphone = place.using.microphone;
      const seeing =
        camera !== undefined && parts.sensorStatus?.(camera.id)?.camera !== false
          ? camera
          : undefined;
      const hearing =
        microphone !== undefined && parts.sensorStatus?.(microphone.id)?.microphone !== false
          ? microphone
          : undefined;
      if (seeing === undefined && hearing === undefined) {
        throw new Error(`Nothing to watch with in ${place.name}: no camera or microphone is on.`);
      }
      let detection: { at: number; person: boolean } | undefined;
      let checked = false;
      const stopDetections = parts.detections?.((id, result) => {
        if (id !== place.id) return;
        detection = { at: now(), person: result.person };
        checked = true;
      });
      const looks: Look[] = [];
      const listens: Listen[] = [];
      const start = now();
      const until = start + request.seconds * 1000;
      let lastDigest: string | undefined;
      let keptBytes = 0;
      let heardAt = Number.NEGATIVE_INFINITY;
      const watch = startWatch();
      const signal = AbortSignal.any([caller, watch.stop.signal]);
      try {
        while (!signal.aborted && now() < until) {
          const tick = now();
          if (seeing !== undefined) {
            let jpeg: JpegBytes | undefined;
            try {
              jpeg = await parts.frames.latestFrame(place.id);
            } catch {
              jpeg = undefined;
            }
            const digest =
              jpeg === undefined ? undefined : createHash("sha1").update(jpeg).digest("hex");
            const at = now();
            const previous = looks.at(-1);
            const boxes = parts.faces?.boxes(place.id, at) ?? [];
            const fresh =
              detection !== undefined && at - detection.at <= detectionFreshMs
                ? detection.person
                : undefined;
            const seen = {
              person: fresh,
              faces: boxes.length,
              you: boxes.some((box) => box.you),
            };
            if (jpeg !== undefined && digest === lastDigest && previous !== undefined) {
              // The same picture again: nothing moved, and there is nothing new to keep.
              looks.push({ at, thumb: previous.thumb, motion: 0, ...seen });
            } else if (jpeg !== undefined) {
              try {
                const { thumb } = await thumbnails.look(jpeg);
                lastDigest = digest;
                looks.push({
                  at,
                  thumb,
                  jpeg,
                  ...(previous === undefined
                    ? {}
                    : { motion: frameDistance(previous.thumb, thumb) }),
                  ...seen,
                });
                keptBytes += jpeg.length;
                if (keptBytes > maxKeptBytes) keptBytes -= thinPictures(looks);
              } catch {
                // A frame that doesn't decode is skipped; the next one will do.
              }
            }
          }
          if (hearing !== undefined && tick - heardAt >= hearEveryMs) {
            heardAt = tick;
            listens.push({ at: tick, labels: parts.hearing?.(place.id) });
          }
          await sleep(Math.max(0, everyMs - (now() - tick)), signal);
        }
      } finally {
        running.delete(watch);
        stopDetections?.();
      }
      const end = now();
      const sensed = (parts.sensed?.(start, place.id) ?? []).filter((each) => each.at <= end);
      return describeObservation({
        place: place.name,
        start,
        end,
        asked: request.seconds * 1000,
        frames: request.frames,
        camera: seeing?.name,
        microphone: hearing?.name,
        looks,
        listens,
        detects: parts.detections !== undefined && checked,
        knowsFace: parts.faces?.ready() ?? false,
        sensed,
        said: watch.said,
        endedBecause: watch.reason,
      });
    },
  };
}

export interface ObservationInput {
  place: string;
  start: number;
  end: number;
  /** How long was asked for; a shorter watch was stopped. */
  asked: number;
  frames: number;
  camera?: string;
  microphone?: string;
  looks: Look[];
  listens: Listen[];
  /** Whether the detector checked the camera for people while watching. */
  detects: boolean;
  knowsFace: boolean;
  sensed: Sensed[];
  /** What the user said while being watched. */
  said?: Said[];
  /** Why it was ended before the time asked, e.g. the user said they were done. */
  endedBecause?: string;
}

function share(part: number, whole: number): string {
  const ratio = whole === 0 ? 0 : part / whole;
  return ratio >= 0.6 ? "most of the time" : ratio >= 0.25 ? "part of the time" : "now and then";
}

function peopleLine(input: ObservationInput, length: number): string | undefined {
  if (input.camera === undefined || input.looks.length === 0) return undefined;
  if (!input.detects) return "People: can't tell, person detection is off.";
  const known = input.looks.filter((look) => look.person !== undefined);
  const seen = known.filter((look) => look.person === true);
  if (known.length === 0) return "People: can't tell, the camera wasn't checked for people.";
  if (seen.length === 0) return "People: nobody in view.";
  const firstSeen = seen[0] as Look;
  const lastSeen = seen.at(-1) as Look;
  const ratio = seen.length / known.length;
  const when =
    ratio >= 0.95
      ? "someone in view the whole time"
      : `someone in view about ${offset(ratio * length)} of ${offset(length)}, between ${offset(firstSeen.at - input.start)} and ${offset(lastSeen.at - input.start)}`;
  let who: string;
  if (!input.knowsFace) who = "Varys doesn't know the user's face yet";
  else {
    const you = seen.filter((look) => look.you).length;
    const faces = seen.filter((look) => look.faces > 0).length;
    who =
      you > 0
        ? `the user, by face, ${share(you, seen.length)}`
        : faces > 0
          ? "the faces seen aren't the user's"
          : "no face clear enough to tell who";
  }
  return `People: ${when}; ${who}.`;
}

function movementLines(input: ObservationInput, length: number): string[] {
  const moves = input.looks.filter((look) => look.motion !== undefined);
  if (moves.length === 0) return [];
  const bucketMs =
    bucketChoicesMs.find((each) => Math.ceil(length / each) <= maxBuckets) ??
    (bucketChoicesMs.at(-1) as number);
  const count = Math.max(1, Math.ceil(length / bucketMs));
  const digits: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const inside = moves.filter(
      (look) =>
        look.at - input.start >= index * bucketMs && look.at - input.start < (index + 1) * bucketMs,
    );
    const mean = inside.reduce((sum, look) => sum + (look.motion ?? 0), 0) / (inside.length || 1);
    digits.push(inside.length === 0 ? "-" : String(motionLevel(mean)));
  }
  // The watch ends a moment into the last stretch, before any frame there.
  if (digits.length > 1 && digits.at(-1) === "-") digits.pop();
  const active = moves.filter((look) => motionLevel(look.motion ?? 0) >= 1);
  const firstMove = active[0];
  const lastMove = active.at(-1);
  const span =
    firstMove === undefined || lastMove === undefined
      ? "still the whole time"
      : active.length >= 0.9 * moves.length
        ? "moving the whole time"
        : `moving between ${offset(firstMove.at - input.start)} and ${offset(lastMove.at - input.start)}`;
  const lines = [
    `Movement, each digit ${bucketMs / 1000} s from 0 still to 9 a lot: ${digits.join(" ")}; ${span}.`,
  ];
  if (firstMove !== undefined && lastMove !== undefined) {
    const during = input.looks.filter(
      (look) => look.at >= firstMove.at - 1000 && look.at <= lastMove.at + 1000,
    );
    const repeat = findRepetition(during);
    if (repeat !== undefined) {
      lines.push(
        `Repeated movement: about ${repeat.count} times, one every ${(repeat.periodMs / 1000).toFixed(1)} s, between ${offset(repeat.from - input.start)} and ${offset(repeat.to - input.start)}.`,
      );
    } else if (lastMove.at - firstMove.at >= minRepeatLookMs) {
      // Said, so the agent knows Varys looked for repeats rather than that it can't count.
      lines.push("Repeated movement: none that stood out.");
    }
  }
  return lines;
}

function heardLine(input: ObservationInput): string | undefined {
  if (input.microphone === undefined || input.listens.length === 0) return undefined;
  const known = input.listens.filter((listen) => listen.labels !== undefined);
  if (known.length === 0) return "Heard: can't tell, sounds are off.";
  const counts = new Map<string, number>();
  for (const listen of known) {
    for (const label of new Set(listen.labels)) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4);
  if (top.length === 0) return "Heard: nothing that stood out.";
  return `Heard: ${top.map(([label, times]) => `${label} ${share(times, known.length)}`).join(", ")}.`;
}

/**
 * What the user said while being watched, each at its time: `Said: 0:12 "these are the
 * invoices"; 1:40 "then it goes here".` The words are quoted, as they are what was heard.
 */
function saidLine(said: readonly Said[], start: number): string | undefined {
  if (said.length === 0) return undefined;
  const parts: string[] = [];
  let length = 0;
  for (const each of said) {
    const part = `${offset(each.at - start)} "${each.words}"`;
    if (length + part.length > maxSaidTotal) {
      parts.push(`and ${said.length - parts.length} more`);
      break;
    }
    parts.push(part);
    length += part.length;
  }
  return `Said: ${parts.join("; ")}.`;
}

function frameNote(look: Look, start: number): string {
  const who =
    look.person === true
      ? `someone in view${look.you ? " (the user)" : ""}`
      : look.person === false
        ? "nobody in view"
        : undefined;
  const moving = motionLevel(look.motion ?? 0) >= 1 ? "moving" : "still";
  return `${offset(look.at - start)} (${clockSeconds(look.at)}): ${who === undefined ? moving : `${who}, ${moving}`}`;
}

/** The summary and key frames of a watch, from what was gathered. */
export function describeObservation(input: ObservationInput): Observation {
  const length = input.end - input.start;
  const through = [input.camera, input.microphone].filter((name) => name !== undefined);
  const lines = [
    `Watched ${input.place} for ${offset(length)} (${clockSeconds(input.start)} to ${clockSeconds(input.end)})${through.length === 0 ? "" : ` through ${through.join(" and ")}`}.`,
  ];
  if (input.endedBecause !== undefined) {
    lines[0] += ` Ended early, ${offset(input.asked)} was asked: ${input.endedBecause}.`;
  } else if (length < input.asked - 2000) {
    lines[0] += ` Stopped early, ${offset(input.asked)} was asked.`;
  }
  if (input.camera === undefined) lines.push("- Camera: none on, so only sounds.");
  else if (input.looks.length === 0) lines.push("- Camera: no picture came.");
  const people = peopleLine(input, length);
  if (people !== undefined) lines.push(`- ${people}`);
  for (const line of movementLines(input, length)) lines.push(`- ${line}`);
  const heard = heardLine(input);
  if (heard !== undefined) lines.push(`- ${heard}`);
  if (input.sensed.length > 0) {
    lines.push(
      `- Noticed: ${input.sensed.map((each) => `${each.text} at ${offset(each.at - input.start)}`).join("; ")}.`,
    );
  }
  const said = saidLine(input.said ?? [], input.start);
  if (said !== undefined) lines.push(`- ${said}`);
  const picked = pickKeyFrames(input.looks, input.frames, {
    pickable: (index) => input.looks[index]?.jpeg !== undefined,
  });
  const frames = picked.map((index) => {
    const look = input.looks[index] as Look;
    return { at: look.at, jpeg: look.jpeg as JpegBytes, note: frameNote(look, input.start) };
  });
  if (frames.length > 0) {
    const times = frames.map((frame) => offset(frame.at - input.start)).join(", ");
    lines.push(
      frames.length === 1
        ? input.frames > 1
          ? `- Frames: 1, at ${times}; the view barely changed.`
          : `- Frames: 1, at ${times}.`
        : `- Frames: ${frames.length} that differ most from each other, at ${times}.`,
    );
  }
  return { text: lines.join("\n"), frames };
}

/** An app that came to the front while the screen was watched. */
export interface Front {
  at: number;
  app: string;
}

export interface ScreenWatchInput {
  start: number;
  end: number;
  /** How long was asked for; a shorter watch was stopped. */
  asked: number;
  frames: number;
  looks: Look[];
  fronts: Front[];
  /** How many different pictures of the screen were taken. */
  pictures: number;
  /** What the user said while being watched. */
  said?: Said[];
  /** Why it was ended before the time asked, e.g. the user said they were done. */
  endedBecause?: string;
}

/** The most apps the summary names in turn; more are summed up. */
const maxFronts = 15;

/** The summary and key frames of watching the screen, from what was gathered. */
export function describeScreenWatch(input: ScreenWatchInput): Observation {
  const length = input.end - input.start;
  const lines = [
    `Watched the screen for ${offset(length)} (${clockSeconds(input.start)} to ${clockSeconds(input.end)}).`,
  ];
  if (input.endedBecause !== undefined) {
    lines[0] += ` Ended early, ${offset(input.asked)} was asked: ${input.endedBecause}.`;
  } else if (length < input.asked - 2000) {
    lines[0] += ` Stopped early, ${offset(input.asked)} was asked.`;
  }
  if (input.fronts.length > 0) {
    const named = input.fronts
      .slice(0, maxFronts)
      .map((front) => `${front.app} at ${offset(front.at - input.start)}`);
    const more = input.fronts.length - maxFronts;
    lines.push(`- In front: ${named.join(", ")}${more > 0 ? `, then ${more} more switches` : ""}.`);
  } else {
    lines.push("- In front: can't tell which app.");
  }
  lines.push(
    input.pictures === 1
      ? "- Pictures: 1; the screen didn't change."
      : `- Pictures: ${input.pictures}, taken as the screen changed.`,
  );
  const said = saidLine(input.said ?? [], input.start);
  if (said !== undefined) lines.push(`- ${said}`);
  const picked = pickKeyFrames(input.looks, input.frames, {
    pickable: (index) => input.looks[index]?.jpeg !== undefined,
  });
  const frames = picked.map((index) => {
    const look = input.looks[index] as Look;
    const app = look.app === undefined ? "" : `: ${look.app} in front`;
    return {
      at: look.at,
      jpeg: look.jpeg as JpegBytes,
      note: `${offset(look.at - input.start)} (${clockSeconds(look.at)})${app}`,
    };
  });
  if (frames.length > 0) {
    const times = frames.map((frame) => offset(frame.at - input.start)).join(", ");
    lines.push(
      frames.length === 1
        ? `- Frames: 1, at ${times}.`
        : `- Frames: ${frames.length} that differ most from each other, at ${times}.`,
    );
  }
  return { text: lines.join("\n"), frames };
}
