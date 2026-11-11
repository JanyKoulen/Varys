// Every utterance in a scene gets its own id, and its audio is that id repeated. Whoever ends
// up with the samples (the phone's speaker, GPT-Live, the wake word) can tell what was said
// and by whom, without any real speech.

/** How long one spoken word lasts in a scene. */
export const wordMs = 300;

export interface Sound {
  id: number;
  /** Who made it, e.g. "user", "live" (GPT-Live's voice) or "tts" (text-to-speech). */
  source: string;
  text: string;
  /** Samples in the whole utterance at its sample rate. */
  length: number;
  /** How loud it reaches the microphone, when not the usual for its source. */
  levelDb?: number;
}

export interface SoundRun {
  /** Undefined for audio no scene made: silence, or two sounds mixed together. */
  sound: Sound | undefined;
  samples: number;
}

/** Two sounds mixed together add up past the loudest sample, so a mix is never a sound. */
const firstId = 20_000;

export function wordsOf(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

export function speechMs(text: string): number {
  return Math.max(1, wordsOf(text).length) * wordMs;
}

export function createSounds() {
  const sounds = new Map<number, Sound>();
  let next = firstId;

  return {
    /** A new utterance and its audio at `sampleRate`, as long as saying `text` takes. */
    make(
      source: string,
      text: string,
      sampleRate: number,
      ms = speechMs(text),
      levelDb?: number,
    ): { sound: Sound; samples: Int16Array } {
      const length = Math.round((ms / 1000) * sampleRate);
      const sound: Sound = {
        id: next,
        source,
        text,
        length,
        ...(levelDb === undefined ? {} : { levelDb }),
      };
      next += 1;
      sounds.set(sound.id, sound);
      return { sound, samples: new Int16Array(length).fill(sound.id) };
    },
    /** Splits audio into stretches of one sound each. */
    runs(samples: Int16Array): SoundRun[] {
      const runs: SoundRun[] = [];
      for (const value of samples) {
        const sound = sounds.get(value);
        const last = runs.at(-1);
        if (last !== undefined && last.sound === sound) last.samples += 1;
        else runs.push({ sound, samples: 1 });
      }
      return runs;
    },
  };
}

export type Sounds = ReturnType<typeof createSounds>;
