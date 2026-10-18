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
/** Lead after the queue ran dry mid-stream. */
const RESUME_LEAD_S = 0.1;
/** Fade applied where playback starts from silence, so it doesn't start with a click. */
const FADE_S = 0.005;

/** Plays PCM chunks back to back on the context's output. */
export function createPlayer(context: AudioContext): Player {
  let nextStart = 0;
  const endTimes = new Map<number, number>();
  const sources = new Set<AudioBufferSourceNode>();

  return {
    play(chunk) {
      const channels = pcm16ToFloat(chunk.samples, chunk.channels);
      const frames = channels[0]?.length ?? 0;
      if (frames === 0) return;
      const now = context.currentTime;
      // Starting fresh, or the previous chunks have already finished: leave room and fade in.
      const fromSilence = nextStart <= now;
      const start = fromSilence
        ? now + (endTimes.has(chunk.streamId) ? RESUME_LEAD_S : START_LEAD_S)
        : nextStart;
      if (fromSilence) fadeIn(channels, Math.round(FADE_S * chunk.sampleRate));
      const buffer = context.createBuffer(chunk.channels, frames, chunk.sampleRate);
      channels.forEach((data, index) => {
        buffer.copyToChannel(data, index);
      });
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.start(start);
      sources.add(source);
      source.onended = () => sources.delete(source);
      nextStart = start + buffer.duration;
      endTimes.set(chunk.streamId, nextStart);
    },
    finished(streamId) {
      const end = endTimes.get(streamId) ?? context.currentTime;
      endTimes.delete(streamId);
      const remainingMs = Math.max(0, (end - context.currentTime) * 1000);
      return new Promise((resolve) => setTimeout(resolve, remainingMs));
    },
    stop() {
      for (const source of sources) source.stop();
      sources.clear();
      endTimes.clear();
      nextStart = 0;
    },
  };
}

function fadeIn(channels: Float32Array[], frames: number): void {
  for (const data of channels) {
    const length = Math.min(frames, data.length);
    for (let i = 0; i < length; i++) data[i] = (data[i] ?? 0) * (i / length);
  }
}
