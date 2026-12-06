import { readFile } from "node:fs/promises";
import { z } from "zod";
import { dot, meanDirection, saveSamplesFile, unitLength } from "../core/embeddings.js";
import type { CustomEvent } from "../core/events.js";
import { personArrivedEvent, personKey, personNameSchema, personSighting } from "../core/people.js";
import { errorMessage } from "../core/unknown.js";
import {
  type FaceLesson,
  type FaceSample,
  faceLesson,
  faceModel,
  faceThreshold,
  storedFaceSample,
} from "./your-face.js";

// People the user names, such as "Anna", whose faces Varys remembers when the user asks: a
// lesson of a few seconds with them at a camera. Like the user's own face, each is kept as a few
// face embeddings, numbers and never a picture, all in ~/.varys/people.json, so the camera can
// say who is there, and an event says when one of them arrives. Forgetting someone takes them
// out of the file.

/** The file in Varys's home that keeps the faces of the people the user named. */
export const peopleFileName = "people.json";
/** The most people Varys remembers: a household and its friends, not a crowd. */
export const maxPeople = 50;

/** Someone the user named, recognised by their face. */
export interface NamedFace {
  /** As the user gave it, e.g. "Anna". */
  name: string;
  /** How alike the face is to theirs, from the threshold up to 1. */
  score: number;
  /** When Varys learned their face, in milliseconds since the epoch. */
  learnedAt: number;
}

export interface StoredPerson {
  name: string;
  samples: FaceSample[];
}

export interface People {
  /** The names Varys remembers, as the user gave them, in the order it learned them. */
  names(): string[];
  /** The name Varys knows someone by, from any spelling of it: "Anna" for "anna". */
  find(name: string): string | undefined;
  /** The person this face is most like, when it is like one of them. */
  match(embedding: readonly number[]): NamedFace | undefined;
  /**
   * Starts learning `name`'s face, from them looking at the camera when asked. Kept, it adds
   * them, or replaces the face of whoever had that name. Throws when Varys can't take one more.
   */
  lesson(name: string): FaceLesson;
  /** Forgets someone's face; false when Varys didn't know them. */
  forget(name: string): boolean;
}

export interface PeopleOptions {
  /** Where the faces are kept between runs. */
  file: string;
  /** The people learned before, from the file. */
  people?: StoredPerson[];
  now?: () => Date;
  /** Writes the file; errors are traced, not thrown. */
  save?: (file: string, text: string) => Promise<void>;
  trace?: (line: string) => void;
}

interface Person extends StoredPerson {
  key: string;
  /** The samples' average direction, which a face is compared with. */
  profile: number[];
  learnedAt: number;
}

const person = (name: string, key: string, samples: FaceSample[]): Person => ({
  name,
  key,
  samples,
  profile: meanDirection(samples),
  learnedAt: Date.parse(samples.at(-1)?.at ?? ""),
});

export function createPeople(options: PeopleOptions): People {
  const now = options.now ?? (() => new Date());
  const save = options.save ?? saveSamplesFile;
  let people: Person[] = [];
  for (const stored of options.people ?? []) {
    const key = personKey(stored.name);
    if (key === undefined || people.some((each) => each.key === key)) continue;
    people.push(person(stored.name, key, stored.samples));
  }

  /** Saves one after another, so an older save never lands over a newer one. */
  let saving = Promise.resolve();
  const persist = () => {
    const stored = people.map(({ name, samples }) => ({ name, samples }));
    const text = `${JSON.stringify({ model: faceModel, people: stored })}\n`;
    saving = saving
      .then(() => save(options.file, text))
      .catch((error: unknown) =>
        options.trace?.(`could not keep the faces of the people you named: ${errorMessage(error)}`),
      );
  };

  const byName = (name: string) => {
    const key = personKey(name);
    return key === undefined ? undefined : people.find((each) => each.key === key);
  };

  return {
    names: () => people.map((each) => each.name),
    find: (name) => byName(name)?.name,
    match(embedding) {
      const face = unitLength(embedding);
      let best: NamedFace | undefined;
      for (const each of people) {
        const score = dot(each.profile, face);
        if (score >= faceThreshold && (best === undefined || score > best.score)) {
          best = { name: each.name, score, learnedAt: each.learnedAt };
        }
      }
      return best;
    },
    lesson(name) {
      const key = personKey(name);
      if (key === undefined) throw new Error("Give the name in Latin letters, e.g. Anna.");
      if (byName(name) === undefined && people.length >= maxPeople) {
        throw new Error(
          `Varys already remembers ${maxPeople} people's faces: forget one before learning another.`,
        );
      }
      return faceLesson(now, (samples) => {
        people = [...people.filter((each) => each.key !== key), person(name, key, samples)];
        persist();
      });
    },
    forget(name) {
      const known = byName(name);
      if (known === undefined) return false;
      people = people.filter((each) => each !== known);
      persist();
      return true;
    },
  };
}

/** Frames that must recognise someone, close together, before they count as arrived. */
const arrivalFrames = 2;
/** How close together those frames must be. */
const arrivalWindowMs = 10_000;
/** Someone seen in a place this recently is still there: coming back is no new arrival. */
const awayMs = 10 * 60_000;

export interface Arrivals {
  /** The people the user named that a camera's frame recognised; returns who just arrived. */
  observe(place: string, seen: readonly NamedFace[], at: number): NamedFace[];
}

/**
 * When someone the user named arrives in a place: recognised in two frames close together, so
 * one stray frame isn't Anna, and not seen there in the last ten minutes, so walking out of view
 * and back isn't a new arrival. Someone just learned is already there, in front of the camera.
 */
export function createArrivals(): Arrivals {
  const seen = new Map<string, { hits: number[]; lastSeen: number }>();
  return {
    observe(place, faces, at) {
      const arrived: NamedFace[] = [];
      for (const face of faces) {
        const id = `${place}\n${face.name}`;
        const each = seen.get(id) ?? { hits: [], lastSeen: Number.NEGATIVE_INFINITY };
        seen.set(id, each);
        if (at - each.lastSeen < awayMs || at - face.learnedAt < awayMs) {
          each.lastSeen = at;
          continue;
        }
        each.hits = [...each.hits.filter((hit) => at - hit <= arrivalWindowMs), at];
        if (each.hits.length < arrivalFrames) continue;
        each.hits = [];
        each.lastSeen = at;
        arrived.push(face);
      }
      return arrived;
    },
  };
}

/** The event for someone arriving in a place, e.g. `anna_arrived` with "Anna, 82% sure". */
export function arrivalEvent(face: NamedFace, place: string, at: number): CustomEvent | undefined {
  const name = personArrivedEvent(face.name);
  if (name === undefined) return undefined;
  return {
    type: "custom",
    name,
    source: "camera",
    deviceId: place,
    data: personSighting(face.name, face.score),
    at: new Date(at).toISOString(),
  };
}

/** A person as read back from the file: one that doesn't fit is left out, not the whole file. */
const storedPerson = z.looseObject({
  name: personNameSchema,
  samples: z.array(storedFaceSample).min(1),
});
const storedFile = z.object({ model: z.string(), people: z.array(z.unknown()) });

/** The people kept in `file`; none if it is missing, unreadable or from another face model. */
export async function loadPeople(file: string): Promise<StoredPerson[]> {
  try {
    const stored = storedFile.safeParse(JSON.parse(await readFile(file, "utf8")));
    if (!stored.success || stored.data.model !== faceModel) return [];
    return stored.data.people.flatMap((each) => {
      const parsed = storedPerson.safeParse(each);
      return parsed.success ? [{ name: parsed.data.name, samples: parsed.data.samples }] : [];
    });
  } catch {
    return [];
  }
}
