import { MIC_SAMPLE_RATE, playbackMessage } from "../../src/sensors/binary.js";
import type { SensorHub } from "../../src/sensors/hub.js";
import type { Sounds } from "./sounds.js";

/** A stretch of audio the phone played, in scene time. */
export interface Played {
  device: string;
  /** Playback stream; two streams playing at once are two voices at once. */
  stream: number;
  /** "live", "tts" or "chime". */
  source: string;
  text: string;
  /** Milliseconds since the scene started. */
  start: number;
  end: number;
}

const micChunkMs = 100;

/**
 * A paired phone attached to the real sensor hub. It plays what the server sends in real time
 * (on the fake clock), reports each stream as played once it has finished, and sends microphone
 * audio the way the sensor page does.
 */
export function createPhone(
  hub: SensorHub,
  deviceId: string,
  sounds: Sounds,
  played: Played[],
  /** Scene time in milliseconds. */
  now: () => number,
) {
  /** Where each stream's playback has got to. */
  const playheads = new Map<number, number>();

  const sensor = hub.attach(deviceId, {
    sendJson(message) {
      if (message.type === "play-stop") {
        // The phone goes quiet at once: what was queued for the stream never plays.
        const at = now();
        for (let i = played.length - 1; i >= 0; i--) {
          const entry = played[i];
          if (entry === undefined || entry.stream !== message.streamId) continue;
          if (entry.start >= at) played.splice(i, 1);
          else entry.end = Math.min(entry.end, at);
        }
        playheads.delete(message.streamId);
        return;
      }
      if (message.type !== "play-end") return;
      const { streamId } = message;
      const end = playheads.get(streamId) ?? now();
      setTimeout(
        () => {
          playheads.delete(streamId);
          sensor.played(streamId);
        },
        Math.max(0, end - now()),
      );
    },
    sendBinary(bytes) {
      const chunk = playbackMessage.parse(bytes);
      let at = Math.max(playheads.get(chunk.streamId) ?? 0, now());
      for (const run of sounds.runs(chunk.samples)) {
        const ms = (run.samples / chunk.channels / chunk.sampleRate) * 1000;
        // The only audio no scene made is the wake chime.
        const source = run.sound?.source ?? "chime";
        const text = run.sound?.text ?? "";
        const last = played.findLast((entry) => entry.stream === chunk.streamId);
        if (
          last !== undefined &&
          Math.abs(last.end - at) < 1 &&
          last.source === source &&
          last.text === text
        ) {
          last.end += ms;
        } else {
          played.push({
            device: deviceId,
            stream: chunk.streamId,
            source,
            text,
            start: at,
            end: at + ms,
          });
        }
        at += ms;
      }
      playheads.set(chunk.streamId, at);
    },
    bufferedAmount: () => 0,
  });
  sensor.status({ camera: true, microphone: true });

  return {
    id: deviceId,
    /** Streams microphone audio in real time, as the phone hears someone talk. */
    hear(samples: Int16Array): void {
      const step = (MIC_SAMPLE_RATE * micChunkMs) / 1000;
      for (let start = 0, index = 0; start < samples.length; start += step, index += 1) {
        const piece = samples.subarray(start, start + step);
        setTimeout(() => sensor.audio(piece), index * micChunkMs);
      }
    },
  };
}

export type Phone = ReturnType<typeof createPhone>;
