import type { Conductor } from "../conversation/conductor.js";
import { defined } from "../core/defined.js";
import type {
  AudioChunk,
  AudioSink,
  AudioStream,
  DeviceListener,
  TextToSpeech,
} from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import type { RecentEvents } from "../memory/recent-events.js";
import type { ActivityDetail } from "../server/activity.js";
import { createSpeech, type Speech, type SpeechStart } from "../voice/speech.js";
import { createSpeechPace } from "../voice/speech-pace.js";

// Everything Varys says, in its one voice and in turn on each device: through an open live
// conversation when there is one, otherwise with text-to-speech. Keeps what is being said on
// each device, so it can be stopped, and when the user last heard something there.

/** Only a reply this short is dropped for coming late; anything longer is still said. */
const lateMaxChars = 60;

export interface SpeakingParts {
  /** What follows each device; one that can `say` speaks for Varys in an open conversation. */
  listeners: readonly DeviceListener[];
  /** Decides who speaks on each device, one at a time. */
  conductor: Conductor;
  textToSpeech?: TextToSpeech;
  speakers: AudioSink;
  recent: Pick<RecentEvents, "recordSpoken">;
  /** The speaker for a device, or the one Varys last used when none is named. */
  speakerFor: (deviceId: string | undefined) => string | undefined;
  nameOf: (deviceId: string) => string;
  /** Told each thing Varys starts to say, for the trace of the routine running now. */
  trace: (moment: string) => void;
  log: (line: string, detail?: ActivityDetail) => void;
  /** Detail the log leaves out without --verbose. */
  traceLine: (line: string) => void;
  now: () => number;
}

export interface Speaking {
  /** Says it in turn on the device, after anything already queued there. */
  speak(text: string, deviceId?: string, options?: { exact?: boolean }): Promise<void>;
  /**
   * Says it now on `target`, for a caller that already has the device's turn: in the open
   * conversation's voice if there is one, otherwise with text-to-speech.
   */
  sayNow(text: string, target: string | undefined, options?: { exact?: boolean }): Promise<void>;
  /** Says text as it is written, sentence by sentence. */
  startSpeech(deviceId?: string, options?: SpeechStart): Speech;
  /** Stops at once whatever Varys is saying on the device, or everywhere. */
  stopSpeaking(deviceId?: string): void;
  /** When Varys last finished saying something on the device that the user heard. */
  saidOn(deviceId: string): number | undefined;
  /** What Varys is saying on the device now, as far as it has gone. */
  sayingOn(deviceId: string): string;
}

export function createSpeaking(parts: SpeakingParts): Speaking {
  const { conductor, recent, speakerFor, nameOf, log, traceLine, now } = parts;
  /** What is being said on each device, so it can be stopped. */
  const speeches = new Set<{ target: string | undefined; speech: Speech }>();
  /** When Varys last finished saying something on each speaker, heard by the user. */
  const lastSaid = new Map<string | undefined, number>();
  /** How fast the voice makes speech, learned across everything it says. */
  const pace = createSpeechPace();

  /** Says it in turn on the device, after anything already queued there. */
  function speak(
    text: string,
    deviceId?: string,
    options: { exact?: boolean } = {},
  ): Promise<void> {
    const target = speakerFor(deviceId);
    parts.trace(`said ${JSON.stringify(text)}`);
    // Without a live conversation to say it, synthesis starts now; only playback waits.
    if (!parts.listeners.some((listener) => listener.say !== undefined)) {
      const speech = startSpeech(target);
      speech.end(text);
      return speech.done.then(() => inform(text, target));
    }
    return conductor.turn(target, () => sayNow(text, target, options));
  }

  /** Lets an open conversation know what Varys said outside it. */
  function inform(text: string, target: string | undefined): void {
    if (target === undefined) return;
    for (const listener of parts.listeners) listener.inform?.(target, text);
  }

  /**
   * Says it now, in the open conversation's voice if there is one, otherwise with
   * text-to-speech. `exact` text is read word for word, never rephrased by a live model.
   */
  async function sayNow(
    text: string,
    target: string | undefined,
    options: { exact?: boolean } = {},
  ): Promise<void> {
    const voice = async () => {
      const speech = startSpeech(target, { queued: false });
      speech.end(text);
      await speech.done;
      inform(text, target);
    };
    const live =
      options.exact === true || target === undefined
        ? undefined
        : parts.listeners.reduce<Promise<boolean> | undefined>(
            (sofar, listener) => sofar ?? listener.say?.(target, text),
            undefined,
          );
    if (live === undefined) return voice();
    // The conversation logs the words it actually says.
    recent.recordSpoken(text);
    if (!(await live)) await voice();
  }

  /**
   * Says text as it is written, in Varys's one voice. Synthesis starts with the first
   * sentence, before playback and before the rest of an agent's run, so a greeting isn't stuck
   * behind it; playback waits its turn on the device unless `queued` is false.
   */
  function startSpeech(deviceId?: string, options: SpeechStart = {}): Speech {
    const target = speakerFor(deviceId);
    const voice = target === undefined ? undefined : parts.textToSpeech;
    let late = false;
    const speech = createSpeech({
      now: () => now(),
      pace,
      ...defined({ idleMs: options.idleMs, leadIn: options.leadIn }),
      synthesize: (text, signal) =>
        voice === undefined
          ? Promise.resolve((async function* () {})())
          : voice.synthesize(text, undefined, signal),
      play: (audio, signal) => {
        const readyAt = now();
        const play = async () => {
          if (target === undefined || voice === undefined) return;
          const waited = now() - readyAt;
          if (
            options.lateAfterMs !== undefined &&
            waited > options.lateAfterMs &&
            speech.said().length <= lateMaxChars
          ) {
            late = true;
            speech.stop();
            return;
          }
          const rest = resumable(audio);
          const playsLines = () => parts.speakers.playsLines?.(target) === true;
          try {
            await parts.speakers.play(target, rest.next(playsLines()), signal);
          } catch (error) {
            log(`could not speak on ${nameOf(target)}: ${errorMessage(error)}`);
            // The speaker went away mid-speech, e.g. a phone that locked: the place's speaker
            // as it is now says the rest, once.
            if (!signal.aborted) {
              try {
                await parts.speakers.play(target, rest.next(playsLines()), signal);
              } catch (again) {
                log(`could not speak on ${nameOf(target)} again: ${errorMessage(again)}`);
              }
            }
          } finally {
            rest.close();
          }
        };
        return options.queued === false ? play() : conductor.turn(target, play);
      },
      onError: (error) => log(`could not say a sentence: ${errorMessage(error)}`),
    });
    const entry = { target, speech };
    speeches.add(entry);
    void speech.done.then(() => {
      speeches.delete(entry);
      const said = speech.said();
      if (said === "") return;
      const where = target === undefined ? " (no speaker connected)" : "";
      if (late) {
        traceLine(`not said, as it came too late: "${said}"`);
        return;
      }
      // Stopped before a sound of it played: the user never heard it.
      if (speech.stopped && speech.marks().audio === undefined) {
        traceLine(`not said, as it was stopped first: "${said}"`);
        return;
      }
      lastSaid.set(target, now());
      log(`Varys: "${said}"${where}${speech.stopped ? " (stopped)" : ""}`, { kind: "said" });
      recent.recordSpoken(said);
    });
    return speech;
  }

  function stopSpeaking(deviceId?: string): void {
    const target = deviceId === undefined ? undefined : speakerFor(deviceId);
    for (const entry of [...speeches]) {
      if (deviceId === undefined || entry.target === target) entry.speech.stop();
    }
  }

  function saidOn(deviceId: string): number | undefined {
    return lastSaid.get(speakerFor(deviceId));
  }

  function sayingOn(deviceId: string): string {
    const target = speakerFor(deviceId);
    return [...speeches]
      .filter((entry) => entry.target === target)
      .map((entry) => entry.speech.said())
      .join(" ");
  }

  return { speak, sayNow, startSpeech, stopSpeaking, saidOn, sayingOn };
}

/**
 * A speech's audio, handed to one player after another: the next player starts with what the
 * one before may not have played when it failed, and goes on with what it hadn't read. For a
 * player that streams, that is the piece it was playing; for one that plays whole lines, every
 * piece it read, as none of it may have been heard. A player that stops reading doesn't end the
 * audio; `close` does.
 */
function resumable(audio: AudioStream): {
  next(playsLines: boolean): AudioStream;
  close(): void;
} {
  const source = audio[Symbol.asyncIterator]();
  const over: IteratorResult<AudioChunk> = { done: true, value: undefined };
  /** The current player. */
  let player = 0;
  /** A piece being read, which goes to whichever player is current once it comes. */
  let reading: Promise<IteratorResult<AudioChunk>> | undefined;
  /** What the current player read that the user may not have heard. */
  let unheard: AudioChunk[] = [];
  return {
    next(playsLines) {
      player += 1;
      const mine = player;
      const again = unheard;
      unheard = [];
      const handed = (piece: AudioChunk): IteratorResult<AudioChunk> => {
        if (!playsLines) unheard = [];
        unheard.push(piece);
        return { done: false, value: piece };
      };
      const pieces: AsyncIterator<AudioChunk> = {
        async next() {
          if (mine !== player) return over;
          const piece = again.shift();
          if (piece !== undefined) return handed(piece);
          reading ??= source.next();
          const read = await reading;
          if (mine !== player) return over;
          reading = undefined;
          if (read.done !== true) return handed(read.value);
          // A player that streams has played all it read; one of whole lines plays it now.
          if (!playsLines) unheard = [];
          return read;
        },
        async return() {
          return over;
        },
      };
      return { [Symbol.asyncIterator]: () => pieces };
    },
    close() {
      player += 1;
      void source.return?.()?.catch(() => {});
    },
  };
}
