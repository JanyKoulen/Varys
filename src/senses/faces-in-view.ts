import type { FaceBox, SeenFace } from "../core/providers.js";
import { facingTurn } from "../vision/faces.js";
import { type FaceLesson, learnMaxTurn, learnMinSize, type YourFace } from "../vision/your-face.js";

// Who the cameras see: the faces in each camera's latest frames, told apart from the user's
// face once Varys has learned it. Sessions hear it through `now`, so they know whether it is
// the user at the desk without looking at a picture.

interface Sighting {
  at: number;
  faces: SeenFace[];
}

/** A sighting older than this says nothing about who is there now. */
const freshMs = 15_000;
/** Frames this close to the user's words count as taken while they spoke. */
const spokeWindowMs = 3000;
/** Sightings kept per camera; enough to cover the time the user spoke. */
const keptSightings = 6;

export interface FacesInView {
  /** Records the faces in a camera's frame; none when nobody was in view. */
  saw(deviceId: string, faces: readonly SeenFace[], at: number): void;
  /**
   * The user just spoke here in their own voice: if exactly one face was in view, close and
   * head on, it is theirs to learn. Says what it did, for the trace, when there was a face.
   */
  userSpoke(deviceId: string, since: number, now: number): string | undefined;
  /** Who is in view on this camera, in a sentence, when Varys can tell. */
  describe(deviceId: string, now: number): string | undefined;
  /** "you, facing the camera", for the verbose camera line. */
  brief(deviceId: string, now: number): string | undefined;
  /**
   * Whether someone faces this camera now: "facing" for the user head on (anyone, until Varys
   * knows their face), "away" when nobody is in view or they are turned away, undefined when the
   * camera has sent nothing lately. With the computer's own camera, it says whether the user
   * looks at the screen.
   */
  watching(deviceId: string, now: number): "facing" | "away" | undefined;
  /** Where the faces are in this camera's latest frame, and which one is the user's. */
  boxes(deviceId: string, now: number): { box: FaceBox; you: boolean }[];
  /** Whether Varys knows the user's face yet. */
  ready(): boolean;
  /** Starts learning the user's face anew, from them looking at a camera when asked. */
  lesson(): FaceLesson;
  /** Calls `listener` with the faces in each new frame from this camera, until unsubscribed. */
  watch(deviceId: string, listener: (faces: readonly SeenFace[], at: number) => void): () => void;
  /** Whether something watches this camera's faces now, such as a lesson. */
  watched(deviceId: string): boolean;
  /** Forgets a camera that went away. */
  forget(deviceId: string): void;
}

interface Who {
  you: boolean;
  /** Faces Varys could tell aren't the user's. */
  others: number;
  /** Faces too small or turned away to tell. */
  unclear: number;
  facing: boolean;
}

export function createFacesInView(yourFace: YourFace): FacesInView {
  const sightings = new Map<string, Sighting[]>();
  const watchers = new Map<string, Set<(faces: readonly SeenFace[], at: number) => void>>();

  const latest = (deviceId: string, now: number) => {
    const last = sightings.get(deviceId)?.at(-1);
    return last !== undefined && now - last.at <= freshMs ? last : undefined;
  };

  const who = (sighting: Sighting): Who => {
    let you = false;
    let facing = false;
    let others = 0;
    let unclear = 0;
    for (const face of sighting.faces) {
      if (face.embedding === undefined) unclear++;
      else if (!you && yourFace.isYou(face.embedding)) {
        you = true;
        facing = Math.abs(face.turn) <= facingTurn;
      } else others++;
    }
    return { you, others, unclear, facing };
  };

  const people = (count: number) => (count === 1 ? "1 other person" : `${count} other people`);

  return {
    saw(deviceId, faces, at) {
      const list = sightings.get(deviceId) ?? [];
      list.push({ at, faces: [...faces] });
      if (list.length > keptSightings) list.splice(0, list.length - keptSightings);
      sightings.set(deviceId, list);
      for (const watcher of watchers.get(deviceId) ?? []) watcher(faces, at);
    },
    userSpoke(deviceId, since, now) {
      const during = (sightings.get(deviceId) ?? []).filter(
        (sighting) => sighting.at >= since - spokeWindowMs && sighting.at <= now,
      );
      if (during.length === 0 || during.every((sighting) => sighting.faces.length === 0)) {
        return undefined;
      }
      if (during.some((sighting) => sighting.faces.length > 1)) {
        return "didn't learn your face: more than one face was in view";
      }
      const candidates = during
        .map((sighting) => sighting.faces[0])
        .filter(
          (face): face is SeenFace & { embedding: number[] } =>
            face?.embedding !== undefined &&
            face.size >= learnMinSize &&
            Math.abs(face.turn) <= learnMaxTurn,
        );
      const best = candidates.sort((a, b) => Math.abs(a.turn) - Math.abs(b.turn))[0];
      if (best === undefined) {
        return "didn't learn your face: it was too far away or turned from the camera";
      }
      return yourFace.learn(best.embedding).note;
    },
    describe(deviceId, now) {
      if (!yourFace.ready()) return undefined;
      const sighting = latest(deviceId, now);
      if (sighting === undefined || sighting.faces.length === 0) return undefined;
      const { you, others, unclear, facing } = who(sighting);
      if (you) {
        const turned = facing ? "facing the camera" : "turned away from the camera";
        return others + unclear === 0
          ? `Varys recognizes the user's face, ${turned}.`
          : `Varys recognizes the user's face, ${turned}, with ${people(others + unclear)}.`;
      }
      if (others > 0) {
        return others + unclear === 1
          ? "Varys doesn't recognize the face in view: it isn't the user."
          : "Varys doesn't recognize the user among the faces in view.";
      }
      return undefined;
    },
    brief(deviceId, now) {
      const sighting = latest(deviceId, now);
      if (sighting === undefined) return undefined;
      const count = sighting.faces.length;
      if (count === 0) return "no face";
      if (!yourFace.ready()) {
        return `${count === 1 ? "1 face" : `${count} faces`}, learning yours (${yourFace.samples()} of 3)`;
      }
      const { you, others, unclear, facing } = who(sighting);
      const parts: string[] = [];
      if (you) parts.push(facing ? "you, facing the camera" : "you, turned away");
      if (others > 0) parts.push(others === 1 ? "1 other face" : `${others} other faces`);
      if (unclear > 0)
        parts.push(
          unclear === 1 ? "1 face too small to tell" : `${unclear} faces too small to tell`,
        );
      return parts.join(", ");
    },
    watching(deviceId, now) {
      const sighting = latest(deviceId, now);
      if (sighting === undefined) return undefined;
      const headOn = (face: SeenFace) => Math.abs(face.turn) <= facingTurn;
      if (!yourFace.ready()) return sighting.faces.some(headOn) ? "facing" : "away";
      return who(sighting).facing ? "facing" : "away";
    },
    boxes(deviceId, now) {
      const sighting = latest(deviceId, now);
      if (sighting === undefined) return [];
      let found = false;
      return sighting.faces.flatMap((face) => {
        if (face.box === undefined) return [];
        const you =
          !found &&
          yourFace.ready() &&
          face.embedding !== undefined &&
          yourFace.isYou(face.embedding);
        if (you) found = true;
        return [{ box: face.box, you }];
      });
    },
    ready: () => yourFace.ready(),
    lesson: () => yourFace.lesson(),
    watch(deviceId, listener) {
      const set = watchers.get(deviceId) ?? new Set();
      set.add(listener);
      watchers.set(deviceId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0 && watchers.get(deviceId) === set) watchers.delete(deviceId);
      };
    },
    watched: (deviceId) => (watchers.get(deviceId)?.size ?? 0) > 0,
    forget(deviceId) {
      sightings.delete(deviceId);
    },
  };
}
