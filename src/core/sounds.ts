import { customEventNamePattern, reservedEventNames } from "./events.js";

/**
 * A sound Varys listens for. It becomes a custom event of the same name, so a routine with
 * `on: doorbell` runs when a microphone hears a doorbell.
 */
export interface SoundKind {
  /** The event name, e.g. `doorbell`. */
  event: string;
  /** How the log and the agent's prompt name it, e.g. "a doorbell". */
  words: string;
  /** AudioSet labels that count as this sound. The most likely one decides. */
  labels: readonly string[];
  /** How likely, from 0 to 1, one check must find it. */
  threshold: number;
  /**
   * How many of the last three checks must find it. Two for sounds that go on, like an alarm,
   * so a single moment that merely resembles one isn't an event; one for short sounds.
   */
  hits: 1 | 2;
  /**
   * Missing it is worse than a false alarm, as with a smoke alarm, so music playing doesn't
   * make it any harder to hear.
   */
  urgent?: true;
}

/**
 * The sounds Varys can hear, with CED-tiny. Each check looks at two seconds of audio, once a
 * second. Knock, alarm clock, baby crying, dog, cat and glass were tuned on real recordings
 * (ESC-50 folds 1-3, with everyday noise) and checked on recordings kept apart (folds 4-5),
 * with `scripts/eval-sounds.mjs`; the rest have no such recordings yet. While music plays, a
 * sound one check is enough for must be heard more clearly, unless it is urgent.
 */
export const soundKinds: readonly SoundKind[] = [
  {
    event: "doorbell",
    words: "a doorbell",
    labels: ["Doorbell", "Ding-dong"],
    threshold: 0.35,
    hits: 1,
  },
  { event: "knock", words: "a knock", labels: ["Knock"], threshold: 0.45, hits: 1 },
  {
    event: "smoke_alarm",
    words: "a smoke alarm",
    labels: ["Smoke detector, smoke alarm", "Fire alarm"],
    threshold: 0.4,
    hits: 2,
    urgent: true,
  },
  {
    event: "alarm_clock",
    words: "an alarm clock",
    labels: ["Alarm clock"],
    threshold: 0.15,
    hits: 1,
  },
  {
    event: "phone_ringing",
    words: "a phone ringing",
    labels: ["Telephone bell ringing", "Ringtone"],
    threshold: 0.45,
    hits: 2,
  },
  {
    event: "baby_crying",
    words: "a baby crying",
    labels: ["Baby cry, infant cry"],
    threshold: 0.2,
    hits: 2,
    urgent: true,
  },
  {
    event: "dog_barking",
    words: "a dog barking",
    labels: ["Bark", "Bow-wow"],
    threshold: 0.25,
    hits: 2,
  },
  {
    event: "cat_meowing",
    words: "a cat meowing",
    labels: ["Meow", "Caterwaul"],
    threshold: 0.25,
    hits: 1,
  },
  {
    event: "glass_breaking",
    words: "glass breaking",
    // The model rarely says "Shatter" for breaking glass; "Breaking" and "Smash, crash" carry it.
    labels: ["Shatter", "Breaking", "Smash, crash"],
    threshold: 0.2,
    hits: 1,
    urgent: true,
  },
  {
    event: "siren",
    words: "a siren",
    labels: [
      "Siren",
      "Civil defense siren",
      "Police car (siren)",
      "Ambulance (siren)",
      "Fire engine, fire truck (siren)",
    ],
    threshold: 0.5,
    hits: 2,
  },
];

export const soundEventNames: readonly string[] = soundKinds.map((kind) => kind.event);

export function soundKind(event: string): SoundKind | undefined {
  return soundKinds.find((kind) => kind.event === event);
}

/** What ends an event name for a sound stopping: `music_stopped` when the music has stopped. */
export const stoppedSuffix = "_stopped";

/** The sound a stop's event name names, e.g. `music` for `music_stopped`; undefined for others. */
export function stoppedSound(event: string): string | undefined {
  if (!event.endsWith(stoppedSuffix)) return undefined;
  const sound = event.slice(0, -stoppedSuffix.length);
  return sound === "" ? undefined : sound;
}

/** How long a sound went on before it stopped, from a stop event's data, e.g. "after 12 min". */
export function soundStoppedAfter(data: string | undefined): string | undefined {
  return data !== undefined && /^after \d{1,4} (s|min)$/.test(data) ? data : undefined;
}

/**
 * How sure the sound watcher was, from a sound event's data, e.g. "72% sure" or "72% sure,
 * over music"; undefined for any other text, which may come from anyone.
 */
export function soundSureness(data: string | undefined): string | undefined {
  return data !== undefined && /^\d{1,3}% sure(, over music)?$/.test(data) ? data : undefined;
}

/** Lowercase words joined by `_`: "Water tap" is `water_tap`, "Police car (siren)" `police_car_siren`. */
function snake(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * The event names any sound the model knows can be waited for by, e.g. `microwave_oven` for
 * "Microwave oven": its whole name, and each part of a name with commas, so "Baby cry, infant
 * cry" is `baby_cry_infant_cry`, `baby_cry` and `infant_cry`. A part two sounds share, such as
 * "inside", names neither. The sounds in `soundKinds` keep their own names and tuning.
 */
export function soundLabelNames(labels: readonly string[]): Map<string, string> {
  const owners = new Map<string, Set<string>>();
  for (const label of labels) {
    for (const part of [label, ...label.split(",")]) {
      const name = snake(part);
      if (!customEventNamePattern.test(name) || reservedEventNames.includes(name)) continue;
      const owner = owners.get(name) ?? new Set<string>();
      owner.add(label);
      owners.set(name, owner);
    }
  }
  const names = new Map<string, string>();
  for (const [name, owner] of owners) {
    const [label] = owner;
    if (owner.size === 1 && label !== undefined && soundKind(name) === undefined) {
      names.set(name, label);
    }
  }
  return names;
}

/**
 * Sound names that share a word with `name`, most shared first, for a name that isn't one:
 * `microwave_beep` is near `microwave_oven` and `beep`.
 */
export function nearSoundNames(name: string, names: Iterable<string>, count = 3): string[] {
  const words = new Set(name.split(/[_-]/).filter((word) => word.length > 2));
  const scored: { name: string; shared: number }[] = [];
  for (const candidate of new Set([...names, ...soundEventNames])) {
    const shared = candidate.split("_").filter((word) => words.has(word)).length;
    if (shared > 0) scored.push({ name: candidate, shared });
  }
  return scored
    .sort((left, right) => right.shared - left.shared || left.name.length - right.name.length)
    .slice(0, count)
    .map((entry) => entry.name);
}
