import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CustomEvent } from "../core/events.js";
import { requireModel } from "../core/model-store.js";
import type { Pcm16Mono16k } from "../core/providers.js";
import {
  nearSoundNames,
  type SoundKind,
  soundEventNames,
  soundKind,
  soundKinds,
  soundLabelNames,
} from "../core/sounds.js";
import type { SpeakingSignal } from "./answer-capture.js";
import { pcm16ToFloat } from "./audio.js";
import { soundTaggerModel } from "./model-catalog.js";
import { loadSherpa } from "./sherpa.js";

export interface TaggedSound {
  name: string;
  prob: number;
}

/** Tags a piece of 16 kHz audio with how likely each AudioSet sound is in it. */
export interface SoundTagger {
  tag(samples: Float32Array): TaggedSound[];
  /** Every sound the model knows, e.g. "Doorbell", when it says. */
  readonly labels?: readonly string[] | undefined;
}

/**
 * The sound names in the model's `class_labels_indices.csv`, in order. Its lines read
 * `0,/m/09x0r,"Speech"`, and a name may hold commas, as in "Baby cry, infant cry".
 */
export function parseSoundLabels(csv: string): string[] {
  const labels: string[] = [];
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const match = /^\d+,[^,]*,(.*)$/.exec(line.trim());
    if (match === null) continue;
    const name = (match[1] ?? "").replace(/^"(.*)"$/, "$1").replaceAll('""', '"');
    if (name !== "") labels.push(name);
  }
  return labels;
}

/** More than the model has: it returns them all. */
const allLabels = 10_000;

/** Loads CED-tiny from the models folder. Throws if `varys setup` hasn't downloaded it. */
export async function loadSoundTagger(modelsDir: string): Promise<SoundTagger> {
  const dir = await requireModel(modelsDir, soundTaggerModel);
  const labelsFile = join(dir, "class_labels_indices.csv");
  const labels = parseSoundLabels(await readFile(labelsFile, "utf8"));
  const tagging = new (loadSherpa().AudioTagging)({
    model: { ced: join(dir, "model.int8.onnx"), numThreads: 1, debug: 0 },
    labels: labelsFile,
  });
  return {
    labels,
    tag(samples) {
      const stream = tagging.createStream();
      stream.acceptWaveform({ samples, sampleRate: sampleRate });
      // Every label: -1 means the model's default, its top five, which hides a doorbell
      // whenever five broader labels such as "Music" or "Inside, small room" score higher.
      return tagging.compute(stream, labels.length > 0 ? labels.length : allLabels);
    },
  };
}

export interface SoundWatcherOptions {
  tagger: SoundTagger;
  publish: (event: CustomEvent) => void;
  /** Event names to listen for. Defaults to every sound in `soundKinds`. */
  listen?: readonly string[];
  /** Nothing is checked on a device while Varys speaks there, so it never hears itself. */
  speaking?: Pick<SpeakingSignal, "isSpeaking">;
  /** The same sound in the same place stays quiet this long after it fired. Defaults to 60 s. */
  cooldownMs?: number;
  /**
   * The event names something waits for now, such as a `when` or a routine's `on:`. Any of
   * them that names a sound the model knows, e.g. `microwave_oven`, is listened for too.
   */
  wanted?: () => Iterable<string>;
  now?: () => number;
}

export interface SoundWatcher {
  /** Takes the next piece of a device's microphone audio. Checks it about once a second. */
  accept(deviceId: string, audio: Pcm16Mono16k): void;
  /**
   * What the device's microphone hears at the moment, most likely first, such as
   * `["speech", "music"]`. Empty when it's quiet or nothing stands out.
   */
  hearing(deviceId: string): string[];
  forget(deviceId: string): void;
  /**
   * What Varys listens for when something waits for this event name, e.g. "a doorbell" or
   * "Microwave oven". Undefined when it isn't a sound, or the model hasn't loaded yet.
   */
  heardAs(name: string): string | undefined;
  /** Sound names close to one that isn't a sound, e.g. `microwave_oven` for `microwave_beep`. */
  soundsNear(name: string): string[];
}

const sampleRate = 16_000;
const windowSamples = 2 * sampleRate;
const hopSamples = sampleRate;
/** About -50 dBFS: quieter windows aren't checked at all, which saves the work. */
const silenceRms = 0.003;
/** How likely a sound must be to show up in what the device hears. */
const hearingThreshold = 0.3;
const hearingCount = 3;
/** What a device hears is forgotten when it hasn't been checked for this long. */
const hearingMaxAgeMs = 5000;
/** Labels too broad to say anything about the room. */
const vagueLabels = new Set(["Silence", "Inside, small room", "Sound effect", "Animal"]);
/**
 * A sound outside `soundKinds`, waited for by name, has no tuning of its own. It counts when
 * it reaches this, and only when it starts: it must have been missing there lately, in less
 * than a quarter of the checks, weighted toward the last two minutes. So waiting for music
 * while music plays waits for the next time it starts, and a broad label such as "Vehicle" by
 * a busy road doesn't fire at once.
 */
const anySoundThreshold = 0.3;
/** How long "lately" is, in checks: about two minutes. */
const recentChecks = 120;
/** A sound heard in more of the recent checks than this has been going on; it didn't start. */
const goingOnShare = 0.25;
/**
 * Music fools the model into hearing a knock or a cat now and then, just over its bar (48% for
 * a 45% knock bar, 30% for a 25% cat). While music plays, a sound one check is enough for
 * needs this much more, a quarter more for a knock: 56%. Measured with
 * `scripts/eval-sounds.mjs` on real recordings under 22 songs and pieces, it still hears 98
 * of the 109 knocks, claps and cats heard before. Hearing such a sound twice was tried too,
 * and lost half the knocks: a knock stands out in only one two-second check. Sounds that go
 * on, such as a dog or a siren, already need two checks, which music didn't fake, so they keep
 * their bar.
 */
const musicRaise = 1.25;
/** How likely the model must think music is for a check to count as hearing it. */
const musicThreshold = 0.5;
/** Music heard this recently still plays: a song has quiet moments. */
const musicMemoryMs = 5000;
/** Labels that are music themselves, such as "Pop music": music playing changes nothing there. */
const musicLabels = /music/i;

/** What a place has sounded like lately: the share of recent checks each label was in. */
interface Lately {
  checks: number;
  share: Map<string, number>;
}

/** A sound being listened for: one of `soundKinds`, or any label waited for by name. */
interface Listened extends SoundKind {
  onlyNew: boolean;
}

interface DeviceEars {
  window: Float32Array;
  filled: number;
  sinceCheck: number;
  /** For each sound, whether each of the last three checks found it, newest last. */
  found: Map<string, boolean[]>;
  firedAt: Map<string, number>;
  hearing: { labels: string[]; at: number };
  lately: Lately;
  /** When a check last heard music. */
  musicAt?: number;
}

/** Takes one check into what the place sounded like lately; silence has no sound in it. */
function learnLately(lately: Lately, probs: ReadonlyMap<string, number>): void {
  lately.checks += 1;
  const rate = Math.max(1 / lately.checks, 1 / recentChecks);
  for (const label of new Set([...lately.share.keys(), ...probs.keys()])) {
    const heard = (probs.get(label) ?? 0) >= anySoundThreshold ? 1 : 0;
    const share = (lately.share.get(label) ?? 0) + rate * (heard - (lately.share.get(label) ?? 0));
    if (share < 0.001) lately.share.delete(label);
    else lately.share.set(label, share);
  }
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return samples.length === 0 ? 0 : Math.sqrt(sum / samples.length);
}

/** "Baby cry, infant cry" becomes "baby cry". */
function shortLabel(label: string): string {
  return (label.split(",")[0] ?? label).trim().toLowerCase();
}

/** What stands out in a check, most likely first, in short words: `["speech", "music"]`. */
function standingOut(probs: ReadonlyMap<string, number>): string[] {
  return [...probs]
    .filter(([label, prob]) => prob >= hearingThreshold && !vagueLabels.has(label))
    .sort((left, right) => right[1] - left[1])
    .slice(0, hearingCount)
    .map(([label]) => shortLabel(label));
}

/**
 * Whether one check heard `kind`, going by its likeliest label. While music plays, a sound one
 * check is enough for must be clearer, unless it is urgent or music itself; a sound waited for
 * by name counts only when it starts, not while it goes on.
 */
function judge(
  kind: Listened,
  probs: ReadonlyMap<string, number>,
  lately: Lately,
  music: boolean,
): { hit: boolean; prob: number; overMusic: boolean } {
  let label = kind.labels[0] ?? "";
  let prob = 0;
  for (const candidate of kind.labels) {
    const value = probs.get(candidate) ?? 0;
    if (value > prob) {
      label = candidate;
      prob = value;
    }
  }
  const goingOn = kind.onlyNew && (lately.share.get(label) ?? 0) > goingOnShare;
  const overMusic = music && !kind.labels.some((name) => musicLabels.test(name));
  const raise = overMusic && kind.hits === 1 && kind.urgent !== true;
  const bar = raise ? kind.threshold * musicRaise : kind.threshold;
  return { hit: prob >= bar && !goingOn, prob, overMusic };
}

/**
 * Listens to microphones for everyday sounds, such as a doorbell, a smoke alarm or a baby
 * crying, with a small model that runs on this computer. Each sound it hears becomes a custom
 * event, e.g. `doorbell`, that routines can run on. No audio leaves the computer or is kept.
 */
export function createSoundWatcher(options: SoundWatcherOptions): SoundWatcher {
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const listen = new Set(options.listen ?? soundEventNames);
  const kinds: Listened[] = soundKinds
    .filter((kind) => listen.has(kind.event))
    .map((kind) => ({ ...kind, onlyNew: false }));
  const devices = new Map<string, DeviceEars>();
  let labelNames: { labels: readonly string[]; names: Map<string, string> } | undefined;
  const namesOf = (): Map<string, string> => {
    const labels = options.tagger.labels ?? [];
    if (labelNames?.labels !== labels) labelNames = { labels, names: soundLabelNames(labels) };
    return labelNames.names;
  };
  /** The sounds to check: the listened ones, and any sound something waits for by name. */
  const listened = (): Listened[] => {
    const wanted = options.wanted?.();
    if (wanted === undefined) return kinds;
    const all = [...kinds];
    for (const name of new Set(wanted)) {
      if (all.some((kind) => kind.event === name)) continue;
      const tuned = soundKind(name);
      if (tuned !== undefined) {
        all.push({ ...tuned, onlyNew: false });
        continue;
      }
      const label = namesOf().get(name);
      if (label === undefined) continue;
      all.push({
        event: name,
        words: label,
        labels: [label],
        threshold: anySoundThreshold,
        hits: 1,
        onlyNew: true,
      });
    }
    return all;
  };

  /** What the model hears in the latest two seconds; nothing in silence, undefined if it failed. */
  const tagWindow = (ears: DeviceEars): Map<string, number> | undefined => {
    const samples = ears.window.slice(0, ears.filled);
    if (rms(samples) < silenceRms) return new Map();
    try {
      return new Map(options.tagger.tag(samples).map((tag) => [tag.name, tag.prob]));
    } catch {
      return undefined;
    }
  };

  const check = (deviceId: string, ears: DeviceEars) => {
    const time = now();
    if (options.speaking?.isSpeaking(deviceId) === true) {
      ears.found.clear();
      return;
    }
    const probs = tagWindow(ears);
    if (probs === undefined) return;
    if ((probs.get("Music") ?? 0) >= musicThreshold) ears.musicAt = time;
    const music = ears.musicAt !== undefined && time - ears.musicAt <= musicMemoryMs;
    ears.hearing = { labels: standingOut(probs), at: time };
    const sounds = listened();
    // A sound no longer listened for starts afresh if it is again, not with hits from back then.
    const names = new Set(sounds.map((kind) => kind.event));
    for (const name of ears.found.keys()) if (!names.has(name)) ears.found.delete(name);

    for (const kind of sounds) {
      const { hit, prob, overMusic } = judge(kind, probs, ears.lately, music);
      const recent = [...(ears.found.get(kind.event) ?? []), hit].slice(-3);
      ears.found.set(kind.event, recent);
      if (!hit || recent.filter(Boolean).length < kind.hits) continue;
      const firedAt = ears.firedAt.get(kind.event);
      if (firedAt !== undefined && time - firedAt < cooldownMs) continue;
      ears.firedAt.set(kind.event, time);
      ears.found.delete(kind.event);
      const sure = `${Math.round(prob * 100)}% sure`;
      options.publish({
        type: "custom",
        name: kind.event,
        source: "microphone",
        deviceId,
        data: overMusic ? `${sure}, over music` : sure,
        at: new Date(time).toISOString(),
      });
    }
    // After the checks, so a sound is measured against the place as it was before it.
    learnLately(ears.lately, probs);
  };

  return {
    accept(deviceId, audio) {
      let ears = devices.get(deviceId);
      if (ears === undefined) {
        ears = {
          window: new Float32Array(windowSamples),
          filled: 0,
          sinceCheck: 0,
          found: new Map(),
          firedAt: new Map(),
          hearing: { labels: [], at: 0 },
          lately: { checks: 0, share: new Map() },
        };
        devices.set(deviceId, ears);
      }
      let samples = pcm16ToFloat(audio);
      if (samples.length > windowSamples) samples = samples.subarray(-windowSamples);
      // Keep the latest two seconds, newest at the end.
      const keep = Math.min(ears.filled, windowSamples - samples.length);
      ears.window.copyWithin(0, ears.filled - keep, ears.filled);
      ears.window.set(samples, keep);
      ears.filled = keep + samples.length;
      ears.sinceCheck += samples.length;
      if (ears.filled < windowSamples || ears.sinceCheck < hopSamples) return;
      ears.sinceCheck = 0;
      check(deviceId, ears);
    },
    hearing(deviceId) {
      const ears = devices.get(deviceId);
      if (ears === undefined || now() - ears.hearing.at > hearingMaxAgeMs) return [];
      return ears.hearing.labels;
    },
    forget(deviceId) {
      devices.delete(deviceId);
    },
    heardAs(name) {
      return soundKind(name)?.words ?? namesOf().get(name);
    },
    soundsNear(name) {
      if (soundKind(name) !== undefined || namesOf().has(name)) return [];
      return nearSoundNames(name, namesOf().keys());
    },
  };
}
