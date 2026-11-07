import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CustomEvent, Pcm16Mono16k } from "../core/index.js";
import { soundEventNames, soundKinds } from "../core/sounds.js";
import type { SpeakingSignal } from "./answer-capture.js";
import { pcm16ToFloat } from "./audio.js";
import { soundTaggerModel } from "./model-catalog.js";
import { requireModel } from "./model-store.js";
import { loadSherpa } from "./sherpa.js";

export interface TaggedSound {
  name: string;
  prob: number;
}

/** Tags a piece of 16 kHz audio with how likely each AudioSet sound is in it. */
export interface SoundTagger {
  tag(samples: Float32Array): TaggedSound[];
  /** Every sound the model knows, e.g. "Doorbell", when it says. */
  readonly labels?: readonly string[];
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

interface DeviceEars {
  window: Float32Array;
  filled: number;
  sinceCheck: number;
  /** For each sound, whether each of the last three checks found it, newest last. */
  found: Map<string, boolean[]>;
  firedAt: Map<string, number>;
  hearing: { labels: string[]; at: number };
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

/**
 * Listens to microphones for everyday sounds, such as a doorbell, a smoke alarm or a baby
 * crying, with a small model that runs on this computer. Each sound it hears becomes a custom
 * event, e.g. `doorbell`, that routines can run on. No audio leaves the computer or is kept.
 */
export function createSoundWatcher(options: SoundWatcherOptions): SoundWatcher {
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const listen = new Set(options.listen ?? soundEventNames);
  const kinds = soundKinds.filter((kind) => listen.has(kind.event));
  const devices = new Map<string, DeviceEars>();

  const check = (deviceId: string, ears: DeviceEars) => {
    const time = now();
    if (options.speaking?.isSpeaking(deviceId) === true) {
      ears.found.clear();
      return;
    }
    const samples = ears.window.slice(0, ears.filled);
    let tags: TaggedSound[] = [];
    if (rms(samples) >= silenceRms) {
      try {
        tags = options.tagger.tag(samples);
      } catch {
        return;
      }
    }
    const probs = new Map(tags.map((tag) => [tag.name, tag.prob]));
    ears.hearing = {
      labels: [...tags]
        .filter((tag) => tag.prob >= hearingThreshold && !vagueLabels.has(tag.name))
        .sort((left, right) => right.prob - left.prob)
        .slice(0, hearingCount)
        .map((tag) => shortLabel(tag.name)),
      at: time,
    };
    for (const kind of kinds) {
      let best: TaggedSound | undefined;
      for (const label of kind.labels) {
        const prob = probs.get(label) ?? 0;
        if (best === undefined || prob > best.prob) best = { name: label, prob };
      }
      const hit = best !== undefined && best.prob >= kind.threshold;
      const recent = [...(ears.found.get(kind.event) ?? []), hit].slice(-3);
      ears.found.set(kind.event, recent);
      if (!hit || best === undefined) continue;
      if (recent.filter(Boolean).length < kind.hits) continue;
      const firedAt = ears.firedAt.get(kind.event);
      if (firedAt !== undefined && time - firedAt < cooldownMs) continue;
      ears.firedAt.set(kind.event, time);
      ears.found.delete(kind.event);
      options.publish({
        type: "custom",
        name: kind.event,
        source: "microphone",
        deviceId,
        data: `${Math.round(best.prob * 100)}% sure`,
        at: new Date(time).toISOString(),
      });
    }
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
  };
}
