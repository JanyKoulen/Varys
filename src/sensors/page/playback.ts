import type { PlaybackChunk } from "../binary";
import { createResampler, pcm16ToFloat } from "../resample";

export interface Player {
  play(chunk: PlaybackChunk): void;
  /**
   * Resolves once everything queued for this stream has played, with how many times the
   * stream ran dry partway through.
   */
  finished(streamId: number): Promise<{ gaps: number }>;
  /** Silences one stream at once, including what it has queued. */
  cancel(streamId: number): void;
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
  /** Times the stream ran dry partway through. */
  gaps: number;
  /** The last chunk scheduled, so its fade-out can be cancelled when audio follows it. */
  last: { gain: GainNode; fadeFrom: number } | undefined;
  /**
   * One resampler per channel, from the stream's rate to the output's, kept across chunks so
   * the stream plays as one continuous wave instead of separately converted pieces.
   */
  resample: { rate: number; channels: ((input: Float32Array) => Float32Array<ArrayBuffer>)[] };
  /** Scheduled buffers that haven't finished yet, so the stream can be cut off. */
  sources: Set<AudioBufferSourceNode>;
}

/**
 * Plays each stream's PCM chunks back to back on the context's output. Chunks are converted
 * to the output's rate here, continuously per stream, and scheduled sample for sample, so the
 * browser never resamples a short buffer on its own.
 */
export function createPlayer(context: AudioContext): Player {
  const streams = new Map<number, Stream>();
  const sources = new Set<AudioBufferSourceNode>();
  /** Streams cut off; chunks still in flight for them are dropped. */
  const cancelled = new Set<number>();

  return {
    play(chunk) {
      if (cancelled.has(chunk.streamId)) return;
      const now = context.currentTime;
      let stream = streams.get(chunk.streamId);
      const fresh = stream === undefined;
      const resamplers = () => ({
        rate: chunk.sampleRate,
        channels: Array.from({ length: chunk.channels }, () =>
          createResampler(chunk.sampleRate, context.sampleRate),
        ),
      });
      stream ??= {
        nextStart: 0,
        resumeLead: RESUME_LEAD_S,
        gaps: 0,
        last: undefined,
        resample: resamplers(),
        sources: new Set(),
      };
      if (
        stream.resample.rate !== chunk.sampleRate ||
        stream.resample.channels.length !== chunk.channels
      ) {
        stream.resample = resamplers();
      }
      streams.set(chunk.streamId, stream);
      const converters = stream.resample.channels;
      const channels = pcm16ToFloat(chunk.samples, chunk.channels).map(
        (data, index) => converters[index]?.(data) ?? data,
      );
      const frames = channels[0]?.length ?? 0;
      if (frames === 0) return;

      // Starting fresh, or the stream's earlier chunks have already finished: leave room.
      const fromSilence = stream.nextStart <= now + FADE_S;
      let start = stream.nextStart;
      if (fromSilence) {
        start = now + (fresh ? START_LEAD_S : stream.resumeLead);
        if (!fresh) {
          stream.gaps += 1;
          stream.resumeLead = Math.min(MAX_RESUME_LEAD_S, stream.resumeLead * 1.5);
        }
      } else if (stream.last !== undefined) {
        // This chunk follows on: keep the previous one at full volume to its end.
        stream.last.gain.gain.cancelScheduledValues(stream.last.fadeFrom);
      }

      const buffer = context.createBuffer(chunk.channels, frames, context.sampleRate);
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
      const own = stream.sources;
      own.add(source);
      source.onended = () => {
        sources.delete(source);
        own.delete(source);
        gain.disconnect();
      };
      stream.nextStart = end;
      stream.last = { gain, fadeFrom: end - fade };
    },
    finished(streamId) {
      const stream = streams.get(streamId);
      const end = stream?.nextStart ?? context.currentTime;
      const gaps = stream?.gaps ?? 0;
      streams.delete(streamId);
      const remainingMs = Math.max(0, (end - context.currentTime) * 1000);
      return new Promise((resolve) => setTimeout(() => resolve({ gaps }), remainingMs));
    },
    cancel(streamId) {
      const stream = streams.get(streamId);
      streams.delete(streamId);
      cancelled.add(streamId);
      // Stream ids only grow, so a few recent ones are enough to drop late chunks.
      if (cancelled.size > 32) cancelled.delete(cancelled.values().next().value ?? streamId);
      for (const source of stream?.sources ?? []) {
        source.stop();
        sources.delete(source);
      }
    },
    stop() {
      for (const source of sources) source.stop();
      sources.clear();
      streams.clear();
    },
  };
}
