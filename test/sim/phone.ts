import { FRAME_SAMPLES } from "../../src/sensors/call-audio.js";
import type { SensorHub } from "../../src/sensors/hub.js";
import { createFakePeer } from "../sensors/fake-peer.js";
import type { Sounds } from "./sounds.js";

/** A stretch of audio the phone played, in scene time. */
export interface Played {
  device: string;
  /** "live", "tts" or "chime". */
  source: string;
  text: string;
  /** Milliseconds since the scene started. */
  start: number;
  end: number;
}

/** A stretch where the phone played two sounds mixed together: two voices at once. */
export interface Overlap {
  device: string;
  start: number;
  end: number;
}

const frameMs = 20;
/** Calls carry 48 kHz; the phone's microphone hears the 16 kHz scene audio three times over. */
const micFactor = 3;
/**
 * Where a sound starts or stops, the resampler blends a sample or two of it with what is
 * next to it, which may even look like another sound. Longer stretches are what they seem.
 */
const maxBlendSamples = 2;

/**
 * A paired phone attached to the real sensor hub over a fake audio call. Like the browser,
 * it takes a 20 ms frame every 20 ms (on the fake clock) while Varys is speaking and plays
 * it at once, and sends what its microphone hears in 20 ms frames.
 */
export function createPhone(
  hub: SensorHub,
  deviceId: string,
  sounds: Sounds,
  played: Played[],
  overlaps: Overlap[],
  /** Scene time in milliseconds. */
  now: () => number,
  /**
   * The phone's microphone also picks up what its speaker plays, 40 ms later, whenever
   * nobody in the room is talking: the echo a canceller leaves between words.
   */
  echo = false,
) {
  const sensor = hub.attach(deviceId, { sendJson() {} });
  sensor.status({ camera: true, microphone: true });
  const peer = createFakePeer();
  sensor.call(peer);

  const play = (frame: Int16Array) => {
    let at = now();
    let offset = 0;
    for (const run of sounds.runs(frame)) {
      const ms = (run.samples / frame.length) * frameMs;
      const silent = frame[offset] === 0;
      offset += run.samples;
      at += ms;
      if (run.samples <= maxBlendSamples) continue;
      if (run.sound === undefined) {
        if (!silent) {
          const last = overlaps.at(-1);
          if (last !== undefined && Math.abs(last.end - (at - ms)) < 1) last.end = at;
          else overlaps.push({ device: deviceId, start: at - ms, end: at });
        }
        continue;
      }
      const { source, text } = run.sound;
      const last = played.findLast((entry) => entry.device === deviceId);
      if (
        last !== undefined &&
        Math.abs(last.end - (at - ms)) < 1 &&
        last.source === source &&
        last.text === text
      ) {
        last.end = at;
      } else {
        played.push({ device: deviceId, source, text, start: at - ms, end: at });
      }
    }
  };
  /** Scene times (in frames) when the microphone hears someone in the room. */
  const talking = new Set<number>();
  const slot = (ms: number) => Math.round(ms / frameMs);
  const pull = () => {
    const frame = peer.pull();
    play(frame);
    if (echo && frame.some((value) => value !== 0)) {
      setTimeout(() => {
        if (!talking.has(slot(now()))) peer.hear(frame);
      }, 2 * frameMs);
    }
  };
  // The call only runs while Varys has something to play, so hours of scene time stay cheap.
  let call: ReturnType<typeof setInterval> | undefined;
  hub.speaking.onSpeaking((id, speaking) => {
    if (id !== deviceId) return;
    clearInterval(call);
    call = speaking ? setInterval(pull, frameMs) : undefined;
  });

  return {
    id: deviceId,
    /** Streams microphone audio (16 kHz) in real time, as the phone hears someone talk. */
    hear(samples: Int16Array): void {
      const step = FRAME_SAMPLES / micFactor;
      for (let start = 0, index = 0; start < samples.length; start += step, index += 1) {
        const piece = samples.subarray(start, start + step);
        const frame = new Int16Array(piece.length * micFactor);
        piece.forEach((value, i) => {
          frame.fill(value, i * micFactor, (i + 1) * micFactor);
        });
        talking.add(slot(now() + index * frameMs));
        setTimeout(() => peer.hear(frame), index * frameMs);
      }
    },
    hangUp(): void {
      clearInterval(call);
    },
    /** The device goes away, e.g. unplugged or off the Wi-Fi. */
    unplug(): void {
      clearInterval(call);
      sensor.detach();
    },
  };
}

export type Phone = ReturnType<typeof createPhone>;
