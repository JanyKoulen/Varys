import type { PlaybackChunk } from "../binary";
import { pcm16ToFloat } from "../resample";

export interface Player {
  play(chunk: PlaybackChunk): void;
  /** Resolves once everything queued for this stream has played. */
  finished(streamId: number): Promise<void>;
  stop(): void;
}

/** How far ahead the first chunk of a stream is scheduled, so later chunks can arrive late. */
const START_LEAD_S = 0.25;
/** Lead after the queue ran dry mid-stream. It grows each time, up to the maximum. */
const RESUME_LEAD_S = 0.15;
const MAX_RESUME_LEAD_S = 0.5;
/**
 * Fade where playback starts from or falls into silence, so it doesn't click. A chunk's end
 * fades out unless the next chunk arrives in time to follow it.
 */
const FADE_S = 0.008;

interface Stream {
  nextStart: number;
  resumeLead: number;
  /** The last chunk scheduled, so its fade-out can be cancelled when audio follows it. */
  last: { gain: GainNode; fadeFrom: number } | undefined;
}

/** Plays each stream's PCM chunks back to back on the context's output. */
export function createPlayer(context: AudioContext): Player {
  const streams = new Map<number, Stream>();
  const sources = new Set<AudioBufferSourceNode>();

  return {
    play(chunk) {
      const channels = pcm16ToFloat(chunk.samples, chunk.channels);
      const frames = channels[0]?.length ?? 0;
      if (frames === 0) return;
      const now = context.currentTime;
      let stream = streams.get(chunk.streamId);
      const fresh = stream === undefined;
      stream ??= { nextStart: 0, resumeLead: RESUME_LEAD_S, last: undefined };
      streams.set(chunk.streamId, stream);

      // Starting fresh, or the stream's earlier chunks have already finished: leave room.
      const fromSilence = stream.nextStart <= now + FADE_S;
      let start = stream.nextStart;
      if (fromSilence) {
        start = now + (fresh ? START_LEAD_S : stream.resumeLead);
        if (!fresh) stream.resumeLead = Math.min(MAX_RESUME_LEAD_S, stream.resumeLead * 1.5);
      } else if (stream.last !== undefined) {
        // This chunk follows on: keep the previous one at full volume to its end.
        stream.last.gain.gain.cancelScheduledValues(stream.last.fadeFrom);
      }

      const buffer = context.createBuffer(chunk.channels, frames, chunk.sampleRate);
      channels.forEach((data, index) => {
        buffer.copyToChannel(data, index);
      });
      const end = start + buffer.duration;
      const fade = Math.min(FADE_S, buffer.duration / 2);
      const gain = context.createGain();
      if (fromSilence) {
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(1, start + fade);
      } else {
        gain.gain.setValueAtTime(1, start);
      }
      gain.gain.setValueAtTime(1, end - fade);
      gain.gain.linearRampToValueAtTime(0, end);
      gain.connect(context.destination);

      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      source.start(start);
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        gain.disconnect();
      };
      stream.nextStart = end;
      stream.last = { gain, fadeFrom: end - fade };
    },
    finished(streamId) {
      const end = streams.get(streamId)?.nextStart ?? context.currentTime;
      streams.delete(streamId);
      const remainingMs = Math.max(0, (end - context.currentTime) * 1000);
      return new Promise((resolve) => setTimeout(resolve, remainingMs));
    },
    stop() {
      for (const source of sources) source.stop();
      sources.clear();
      streams.clear();
    },
  };
}
