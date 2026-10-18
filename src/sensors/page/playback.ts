import type { PlaybackChunk } from "../binary";
import { pcm16ToFloat } from "../resample";

export interface Player {
  play(chunk: PlaybackChunk): void;
  /** Resolves once everything queued for this stream has played. */
  finished(streamId: number): Promise<void>;
  stop(): void;
}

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
      const buffer = context.createBuffer(chunk.channels, frames, chunk.sampleRate);
      channels.forEach((data, index) => {
        buffer.copyToChannel(data, index);
      });
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      // A little headroom avoids gaps when chunks arrive just in time.
      const start = Math.max(nextStart, context.currentTime + 0.05);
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
