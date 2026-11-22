import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { isRecord } from "../core/unknown.js";
import type { LocalAudioDevice } from "./call-audio.js";
import { cleanDeviceName } from "./protocol.js";

// What the programs Varys runs for the computer's audio and for cameras have in common: the
// Mac's Swift helper, PulseAudio's and ALSA's tools, the Windows helper and ffmpeg. They write
// lines to say how they are doing and raw audio to say what they hear, and they stop now and
// then, when a device comes or goes.

/** A program asked to stop gets this long before it is stopped for good. */
const KILL_MS = 2000;

/**
 * Stops a program, for good if it doesn't stop by itself soon after being asked: ffmpeg
 * waiting on a camera that went quiet, or a program that ignores being asked, would otherwise
 * keep running beside the one started in its place.
 */
export function stopProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_MS).unref();
}

/**
 * Hands each line a program writes to `handle`, trimmed, skipping empty ones. A last line
 * without an ending is handed on when the stream ends, and a character split between two
 * reads is put back together.
 */
export function eachLine(
  stream: Readable | null | undefined,
  handle: (line: string) => void,
): void {
  if (stream === null || stream === undefined) return;
  createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed !== "") handle(trimmed);
  });
}

/**
 * Reads raw PCM16 little-endian audio as it arrives, with `channels` samples to a frame, one
 * after the other. Each call takes the next bytes and returns each channel's samples, keeping a
 * frame that is split between two reads for the next call; undefined while no whole frame is in.
 */
export function createPcm16Reader(channels: number): (chunk: Buffer) => Int16Array[] | undefined {
  const frameBytes = 2 * channels;
  let carry: Buffer | undefined;
  return (chunk) => {
    const bytes = carry === undefined ? chunk : Buffer.concat([carry, chunk]);
    const whole = bytes.length - (bytes.length % frameBytes);
    carry = whole < bytes.length ? bytes.subarray(whole) : undefined;
    if (whole === 0) return undefined;
    const frames = whole / frameBytes;
    const split = Array.from({ length: channels }, () => new Int16Array(frames));
    for (let frame = 0; frame < frames; frame++) {
      for (let channel = 0; channel < channels; channel++) {
        (split[channel] as Int16Array)[frame] = bytes.readInt16LE(frame * frameBytes + channel * 2);
      }
    }
    return split;
  };
}

/**
 * Samples as the bytes a helper reads: PCM16 in this computer's own byte order, which is
 * little-endian on every computer Varys runs on. No copy is made.
 */
export function pcm16Bytes(samples: Int16Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** A helper that stops is started again after this... */
export const RESTART_MS = 2000;
/** ...up to this many times in a row... */
const MAX_RESTARTS = 5;
/** ...where one that ran this long counts as having worked, and the count starts over. */
const STEADY_MS = 60_000;

export interface Restarts {
  /** Whether a run stopped before this one, so this one coming up is news. */
  readonly afterStop: boolean;
  /**
   * Counts a run that started at `startedAt` and stopped. False once runs keep stopping, a few
   * times in a row, so trying again won't help. `expected` is a stop that says nothing is
   * wrong, as when the Mac's audio devices change: the count starts over.
   */
  tryAgain(startedAt: number, expected?: boolean): boolean;
}

export function createRestarts(now: () => number): Restarts {
  let failures = 0;
  return {
    get afterStop() {
      return failures > 0;
    },
    tryAgain(startedAt, expected = false) {
      if (expected || now() - startedAt > STEADY_MS) failures = 0;
      failures += 1;
      return failures <= MAX_RESTARTS;
    },
  };
}

/**
 * The computer's microphones and speakers in a helper's "devices <json>" line, the Mac's or
 * Windows'; undefined for another line. Entries it can't read are left out, names cleaned.
 */
export function parseDevicesLine(line: string): LocalAudioDevice[] | undefined {
  if (!line.startsWith("devices ")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice("devices ".length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.flatMap((entry): LocalAudioDevice[] => {
    if (!isRecord(entry) || typeof entry.uid !== "string" || typeof entry.name !== "string") {
      return [];
    }
    const name = cleanDeviceName(entry.name);
    if (name === undefined) return [];
    return [{ uid: entry.uid, name, input: entry.input === true, output: entry.output === true }];
  });
}
