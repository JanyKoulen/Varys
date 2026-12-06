import type { Conductor } from "../conversation/conductor.js";
import type { LessonProgress } from "../core/embeddings.js";
import type { SeenFace } from "../core/providers.js";
import { listed } from "../core/words.js";
import type { People } from "../vision/people.js";
import { type FaceLesson, learnMaxTurn, learnMinSize } from "../vision/your-face.js";
import type { Utterance } from "../voice/hearing.js";
import type { YourVoice } from "../voice/your-voice.js";
import type { FacesInView } from "./faces-in-view.js";
import type { LessonKind } from "./lesson-words.js";

// Varys learns the user's voice and face by chance as it goes, which can take days. A lesson
// learns one on purpose in seconds: the user talks for a few seconds, or looks at the camera,
// when they ask for it (`varys learn`, setup, or an agent's `learn` tool). Besides the user's own
// voice and face, Varys learns the face of someone the user names, only when the user asks, so
// the camera can say when that person is there. All of it is kept as numbers; nothing is
// recorded.

export type { LessonKind } from "./lesson-words.js";

export interface LessonRequest {
  what: LessonKind;
  /**
   * The place's id or name. Without one, where the user last spoke, else the first place with
   * a microphone (for the voice) or a camera (for the face).
   */
  place?: string;
  /** Said out loud first, e.g. what to do. Without it Varys says nothing, as in the terminal. */
  say?: string;
  /** Someone the user names, e.g. "Anna": a face lesson learns theirs, not the user's. */
  name?: string;
  /** Forgets the face of the person named, rather than learning it. */
  forget?: boolean;
}

/** How a lesson is going. */
export interface LessonUpdate {
  what: LessonKind;
  samples: number;
  needed: number;
  /** Varys is listening or looking for the user now, rather than getting ready. */
  started: boolean;
  /** What just happened, in a sentence for the user. */
  note?: string;
}

export interface LessonResult {
  what: LessonKind;
  learned: boolean;
  /** Varys forgot the face of the person named, as asked. */
  forgot?: boolean;
  samples: number;
  needed: number;
  /** What happened, in a sentence for the user. */
  text: string;
}

/** A place, and whether it has a microphone and a camera to use now. */
export interface LessonPlace {
  id: string;
  name: string;
  microphone: boolean;
  camera: boolean;
}

export interface LessonsParts {
  /** The user's voice, or why Varys doesn't tell voices apart. */
  voice(): YourVoice | { off: string };
  /** The faces the cameras see, `loading` while the face models download; or why it's off. */
  faces(): { faces: FacesInView; loading: boolean } | { off: string };
  /** The people the user named, whose faces Varys remembers when asked. */
  people?: People;
  /** Takes a place's microphone away from the wake word and conversations for a voice lesson. */
  conductor: Pick<Conductor, "enter">;
  places(): LessonPlace[];
  /** Says it in the place, word for word; resolves once said. */
  say(text: string, place: string): Promise<void>;
  /** Varys is speaking in the place now. */
  speaking(place: string): boolean;
  /** Ends a lesson Varys spoke for with a tone, so the user knows they can stop. */
  done?(place: string): void;
  log(line: string): void;
  now?: () => number;
  /** How long a voice lesson listens before it gives up. */
  voiceMs?: number;
  /** How long a face lesson looks before it gives up. */
  faceMs?: number;
  /** How long a lesson waits for a model that is still downloading. */
  loadMs?: number;
}

export interface Lessons {
  /** Each utterance heard in a place: during a voice lesson there, it is what the user said. */
  heard(place: string, utterance: Utterance): void;
  /**
   * Gives a lesson, calling `onUpdate` as it goes. Rejects when Varys can't learn that now;
   * resolves with whether it learned, also when `signal` stops it (then it keeps nothing).
   */
  give(
    request: LessonRequest,
    onUpdate: (update: LessonUpdate) => void,
    signal: AbortSignal,
  ): Promise<LessonResult>;
}

const sampleRate = 16_000;
/** Longer than this without a pause is something playing, which the hearing doesn't call close. */
const maxSpeechMs = 20_000;
/** Varys's own words may still be playing a moment after they were said. */
const quietAfterSayingMs = 10_000;

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** Resolves true once `ready` says so, false when `ms` passed or `signal` aborted first. */
async function until(ready: () => boolean, ms: number, signal: AbortSignal): Promise<boolean> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (signal.aborted || Date.now() >= end) return false;
    await wait(Math.min(250, Math.max(0, end - Date.now())), signal);
  }
  return true;
}

/** Why the face in this frame can't be learned from, or undefined when it can. */
export function faceProblem(faces: readonly SeenFace[]): string | undefined {
  if (faces.length === 0) return "No face in view: look at the camera.";
  if (faces.length > 1) return "More than one face in view: only you, please.";
  const face = faces[0];
  if (face?.embedding === undefined || face.size < learnMinSize) {
    return "Your face is too small to learn: come closer to the camera.";
  }
  if (Math.abs(face.turn) > learnMaxTurn) return "Face the camera, head on.";
  return undefined;
}

/** The user's face in this frame, or why it can't be learned from. */
function yourFaceIn(faces: readonly SeenFace[]): { embedding: number[] } | { problem: string } {
  const problem = faceProblem(faces);
  const embedding = faces[0]?.embedding;
  if (problem !== undefined || embedding === undefined) return { problem: problem ?? "" };
  return { embedding };
}

/**
 * The face of someone the user names, in this frame: the one face that isn't the user's. Or
 * why it can't be learned from, said to the user, who is there with them.
 */
export function personFace(
  faces: readonly SeenFace[],
  name: string,
  isYou: (embedding: readonly number[]) => boolean,
): { embedding: number[] } | { problem: string } {
  const theirs = faces.filter((face) => face.embedding === undefined || !isYou(face.embedding));
  if (theirs.length === 0) {
    return {
      problem:
        faces.length === 0
          ? `No face in view: ${name} should look at the camera.`
          : `Only your face is in view: ${name} should look at the camera.`,
    };
  }
  if (theirs.length > 1) return { problem: `More than one face in view: only ${name}, please.` };
  const face = theirs[0];
  if (face?.embedding === undefined || face.size < learnMinSize) {
    return { problem: `${name}'s face is too small to learn: ${name} should come closer.` };
  }
  if (Math.abs(face.turn) > learnMaxTurn) {
    return { problem: `${name} should face the camera, head on.` };
  }
  return { embedding: face.embedding };
}

export function createLessons(parts: LessonsParts): Lessons {
  const now = parts.now ?? (() => Date.now());
  const voiceMs = parts.voiceMs ?? 45_000;
  const faceMs = parts.faceMs ?? 30_000;
  const loadMs = parts.loadMs ?? 90_000;
  /** Where the user last spoke close to a microphone: where a lesson asked by voice happens. */
  let lastHeard: string | undefined;
  /** The voice lesson going on, which hears what is said in its place. */
  let listening: { place: string; hear: (utterance: Utterance) => void } | undefined;
  /** What the lesson going on learns, e.g. "your voice" or "Anna's face". */
  let running: string | undefined;

  /** "your face", or "Anna's face". */
  const whose = (request: LessonRequest) =>
    request.name === undefined ? `your ${request.what}` : `${request.name}'s ${request.what}`;

  const placeFor = (request: LessonRequest): LessonPlace => {
    const all = parts.places();
    const role = request.what === "voice" ? "microphone" : "camera";
    const wanted = request.place;
    if (wanted !== undefined) {
      const found = all.find(
        (place) => place.id === wanted || place.name.toLowerCase() === wanted.toLowerCase(),
      );
      if (found === undefined) {
        const known = all.map((place) => place.name).join(", ") || "none yet";
        throw new Error(`There is no place called ${wanted}; there is ${known}.`);
      }
      if (!found[role]) throw new Error(`${found.name} has no ${role} on to learn from.`);
      return found;
    }
    const able = all.filter((place) => place[role]);
    const chosen = able.find((place) => place.id === lastHeard) ?? able[0];
    if (chosen === undefined) {
      throw new Error(
        `No ${role} is on, so Varys can't learn ${whose(request)}. Open the console and turn one on.`,
      );
    }
    return chosen;
  };

  const result = (
    what: LessonKind,
    progress: LessonProgress,
    learned: boolean,
    text: string,
  ): LessonResult => ({
    what,
    learned,
    samples: progress.samples,
    needed: progress.needed,
    text,
  });

  async function voiceLesson(
    request: LessonRequest,
    place: LessonPlace,
    onUpdate: (update: LessonUpdate) => void,
    signal: AbortSignal,
  ): Promise<LessonResult> {
    const voice = parts.voice();
    if ("off" in voice) throw new Error(voice.off);
    const update = (progress: LessonProgress, started: boolean, note?: string) =>
      onUpdate({
        what: "voice",
        samples: progress.samples,
        needed: progress.needed,
        started,
        note,
      });
    let lesson = voice.lesson();
    if (!voice.loaded()) {
      update(lesson.progress(), false, "Getting voice recognition ready…");
      if (!(await until(() => voice.loaded(), loadMs, signal)) && !signal.aborted) {
        throw new Error(
          "Voice recognition isn't ready yet: its model is still downloading. Try again in a minute.",
        );
      }
      lesson = voice.lesson();
    }
    let heard = false;
    // From now on what is said there is for the lesson, not the wake word or a conversation.
    const leave = parts.conductor.enter(place.id, "asking", { mic: "answer" });
    let learned = false;
    try {
      if (!signal.aborted && request.say !== undefined) await parts.say(request.say, place.id);
      // Varys's own words, still playing, aren't the user's.
      await until(() => !parts.speaking(place.id), quietAfterSayingMs, signal);
      const since = now();
      if (!signal.aborted) update(lesson.progress(), true);
      learned = await new Promise<boolean>((resolve) => {
        const finish = (done: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
          listening = undefined;
          resolve(done);
        };
        const stop = () => finish(false);
        const timer = setTimeout(stop, voiceMs);
        if (signal.aborted) {
          stop();
          return;
        }
        signal.addEventListener("abort", stop, { once: true });
        listening = {
          place: place.id,
          hear(utterance) {
            if (utterance.startedAt < since) return;
            heard = true;
            if (parts.speaking(place.id)) {
              update(lesson.progress(), true, "Varys was talking then, so that didn't count.");
              return;
            }
            const speechMs =
              (utterance.speech.reduce((sum, piece) => sum + piece.length, 0) / sampleRate) * 1000;
            if (speechMs > maxSpeechMs) {
              update(
                lesson.progress(),
                true,
                "That went on without a pause: say one sentence at a time.",
              );
              return;
            }
            if (!utterance.close) {
              update(
                lesson.progress(),
                true,
                "That was too quiet or far away: speak close to the microphone.",
              );
              return;
            }
            const note = lesson.hear(utterance.speech);
            const progress = lesson.progress();
            update(progress, true, note);
            if (progress.done) finish(true);
          },
        };
      });
    } finally {
      listening = undefined;
      leave();
    }
    const progress = lesson.progress();
    if (learned && lesson.keep()) {
      return result(
        "voice",
        progress,
        true,
        'Varys knows your voice now: a TV or another voice no longer gets its attention without "Hey Varys".',
      );
    }
    if (signal.aborted) {
      return result(
        "voice",
        progress,
        false,
        "Stopped. What Varys knew of your voice is unchanged.",
      );
    }
    const seconds = Math.round(voiceMs / 1000);
    return result(
      "voice",
      progress,
      false,
      heard
        ? `Didn't learn your voice: it heard ${progress.samples} of ${progress.needed} clear samples in ${seconds} seconds. Try again somewhere quiet, close to the microphone.`
        : `Didn't learn your voice: it heard nothing in ${seconds} seconds. Check that the microphone in ${place.name} is on.`,
    );
  }

  async function faceLesson(
    request: LessonRequest,
    place: LessonPlace,
    onUpdate: (update: LessonUpdate) => void,
    signal: AbortSignal,
  ): Promise<LessonResult> {
    let sense = parts.faces();
    if ("off" in sense) throw new Error(sense.off);
    if (sense.loading) {
      onUpdate({
        what: "face",
        samples: 0,
        needed: sense.faces.lesson().progress().needed,
        started: false,
        note: "Getting face recognition ready (a one-time download)…",
      });
      await until(
        () => {
          const now = parts.faces();
          return "off" in now || !now.loading;
        },
        loadMs,
        signal,
      );
      sense = parts.faces();
      if ("off" in sense) throw new Error(sense.off);
      if (sense.loading && !signal.aborted) {
        throw new Error(
          "Face recognition isn't ready yet: it is still downloading. Try again in a minute.",
        );
      }
    }
    const faces = sense.faces;
    const name = request.name;
    const lesson = name === undefined ? faces.lesson() : personLesson(name);
    let said: string | undefined;
    const update = (note?: string) => {
      // The same frame after frame says nothing new.
      if (note !== undefined && note === said) return;
      said = note;
      const progress = lesson.progress();
      onUpdate({
        what: "face",
        samples: progress.samples,
        needed: progress.needed,
        started: true,
        note,
      });
    };
    if (!signal.aborted && request.say !== undefined) await parts.say(request.say, place.id);
    let frames = 0;
    let stopWatching = () => {};
    const learned = await new Promise<boolean>((resolve) => {
      const finish = (done: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        stopWatching();
        resolve(done);
      };
      const stop = () => finish(false);
      const timer = setTimeout(stop, faceMs);
      if (signal.aborted) {
        stop();
        return;
      }
      signal.addEventListener("abort", stop, { once: true });
      update();
      stopWatching = faces.watch(place.id, (seen) => {
        frames += 1;
        const face = name === undefined ? yourFaceIn(seen) : personFace(seen, name, faces.isYou);
        if ("problem" in face) {
          update(face.problem);
          return;
        }
        update(lesson.see(face.embedding));
        if (lesson.progress().done) finish(true);
      });
    });
    const progress = lesson.progress();
    if (learned && lesson.keep()) {
      return result(
        "face",
        progress,
        true,
        name === undefined
          ? "Varys knows your face now: it can tell you from others on camera."
          : `Varys knows ${name}'s face now: it can tell when ${name} is on camera.`,
      );
    }
    const face = whose(request);
    if (signal.aborted) {
      return result("face", progress, false, `Stopped. What Varys knew of ${face} is unchanged.`);
    }
    const seconds = Math.round(faceMs / 1000);
    const tip =
      name === undefined
        ? "Look at the camera, alone, close and head on."
        : `${name} should look at the camera, close and head on, with nobody else but you in view.`;
    return result(
      "face",
      progress,
      false,
      frames === 0
        ? `Didn't learn ${face}: the camera in ${place.name} sent nothing in ${seconds} seconds. Check that it is on.`
        : `Didn't learn ${face}: it saw ${progress.samples} of ${progress.needed} clear looks in ${seconds} seconds. ${said ?? tip}`,
    );
  }

  /** Learns the face of someone the user names, in place of any face known by that name. */
  function personLesson(name: string): FaceLesson {
    if (parts.people === undefined) {
      throw new Error("Varys can't remember other people's faces here.");
    }
    return parts.people.lesson(name);
  }

  /** Forgets the face of someone the user named, when they ask. */
  function forget(name: string | undefined): LessonResult {
    if (name === undefined) {
      throw new Error("Varys forgets only the faces of people the user named: give the name.");
    }
    const known = parts.people?.find(name);
    if (known === undefined || parts.people?.forget(known) !== true) {
      const names = parts.people?.names() ?? [];
      throw new Error(
        names.length === 0
          ? `Varys doesn't remember anyone's face but the user's, so there is no ${name} to forget.`
          : `Varys doesn't remember anyone called ${name}. It remembers ${listed(names)}.`,
      );
    }
    parts.log(`forgot ${known}'s face, as asked`);
    return {
      what: "face",
      learned: false,
      forgot: true,
      samples: 0,
      needed: 0,
      text: `Varys forgot ${known}'s face.`,
    };
  }

  return {
    heard(place, utterance) {
      if (utterance.close) lastHeard = place;
      if (listening?.place === place) listening.hear(utterance);
    },
    async give(request, onUpdate, signal) {
      if (request.name !== undefined && request.what === "voice") {
        throw new Error(
          "Varys learns only the user's own voice. It remembers other people by their face.",
        );
      }
      if (request.forget === true) return forget(request.name);
      if (running !== undefined) {
        throw new Error(`Varys is learning ${running} right now. Try again when it's done.`);
      }
      const place = placeFor(request);
      running = whose(request);
      try {
        const lesson = request.what === "voice" ? voiceLesson : faceLesson;
        const outcome = await lesson(request, place, onUpdate, signal);
        if (request.say !== undefined && !signal.aborted) parts.done?.(place.id);
        parts.log(
          outcome.learned
            ? `learned ${whose(request)} on purpose (${outcome.samples} samples)`
            : `didn't learn ${whose(request)}: ${outcome.text}`,
        );
        return outcome;
      } finally {
        running = undefined;
      }
    },
  };
}
