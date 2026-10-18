/**
 * Sends microphone audio no faster than real time. A phone on Wi-Fi delivers audio in bursts,
 * and GPT-Live drops input that arrives faster than 1.2x real time or in bursts over 5 seconds.
 * Short bursts go straight through; a longer backlog is sent at real-time speed, and audio
 * that falls too far behind is dropped oldest first, so the session hears what is said now.
 */
export interface AudioPacer {
  /** `keep` audio is never dropped, e.g. what was said before the session was ready. */
  push(samples: Int16Array, options?: { keep?: boolean }): void;
  /** Drops anything still waiting and stops the timer. */
  clear(): void;
}

export interface AudioPacerOptions {
  sampleRate: number;
  send: (samples: Int16Array) => void;
  /** Audio that may go out at once before pacing starts. */
  burstMs?: number;
  /** Waiting audio beyond this is dropped, oldest first. */
  maxBacklogMs?: number;
  /** How fast waiting audio goes out, relative to real time. */
  speed?: number;
  tickMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => { cancel(): void };
}

function defaultTimer(callback: () => void, ms: number) {
  const timer = setTimeout(callback, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

export function createAudioPacer(options: AudioPacerOptions): AudioPacer {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? defaultTimer;
  const perMs = options.sampleRate / 1000;
  const burst = (options.burstMs ?? 1000) * perMs;
  const maxBacklog = (options.maxBacklogMs ?? 3000) * perMs;
  const rate = (options.speed ?? 1.1) * perMs;
  const tickMs = options.tickMs ?? 50;

  const queue: Array<{ samples: Int16Array; keep: boolean }> = [];
  let queued = 0;
  let allowance = burst;
  let lastAt = now();
  let timer: { cancel(): void } | undefined;

  const refill = () => {
    const at = now();
    allowance = Math.min(burst, allowance + (at - lastAt) * rate);
    lastAt = at;
  };

  const drain = () => {
    timer = undefined;
    refill();
    let next = queue[0]?.samples;
    // A chunk larger than the burst goes out once the full burst allowance has built up.
    while (next !== undefined && (next.length <= allowance || allowance >= burst)) {
      queue.shift();
      queued -= next.length;
      allowance -= next.length;
      options.send(next);
      next = queue[0]?.samples;
    }
    if (queue.length > 0) {
      timer = setTimer(drain, tickMs);
    }
  };

  return {
    push(samples, { keep = false } = {}) {
      if (samples.length === 0) return;
      queue.push({ samples, keep });
      queued += samples.length;
      for (let i = 0; queued > maxBacklog && i < queue.length - 1; ) {
        const entry = queue[i];
        if (entry === undefined || entry.keep) {
          i++;
          continue;
        }
        queue.splice(i, 1);
        queued -= entry.samples.length;
      }
      if (timer === undefined) drain();
    },
    clear() {
      timer?.cancel();
      timer = undefined;
      queue.length = 0;
      queued = 0;
    },
  };
}
