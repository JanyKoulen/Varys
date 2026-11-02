/**
 * Sends microphone audio no faster than real time. A phone on Wi-Fi delivers audio in bursts,
 * and GPT-Live drops input that arrives faster than 1.2x real time or in bursts over 5 seconds.
 * Short bursts go straight through; a longer backlog is sent at real-time speed, and audio
 * that falls too far behind is dropped oldest first, so the session hears what is said now.
 */
export interface AudioPacer {
  /** `keep` audio is never dropped, e.g. what was said before the session was ready. */
  push(samples: Int16Array, options?: { keep?: boolean }): void;
  /**
   * Audio held while the session started, e.g. what the user said before it opened. Up to
   * `heldBurstMs` of it goes out at once, so the session hears the user now rather than
   * seconds late; the rest is kept and paced like any backlog.
   */
  pushHeld(pieces: Int16Array[]): void;
  /** Drops anything still waiting and stops the timer. */
  clear(): void;
}

export interface AudioPacerOptions {
  sampleRate: number;
  send: (samples: Int16Array) => void;
  /** Audio that may go out at once before pacing starts. */
  burstMs?: number;
  /** Held audio that may go out at once when the session starts. */
  heldBurstMs?: number;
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
  // Under GPT-Live's 5 second limit, with room for the network bunching it up.
  const heldBurst = (options.heldBurstMs ?? 4000) * perMs;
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

  const enqueue = (samples: Int16Array, keep: boolean) => {
    queue.push({ samples, keep });
    queued += samples.length;
  };

  return {
    pushHeld(pieces) {
      let room = heldBurst;
      for (const samples of pieces) {
        if (samples.length === 0) continue;
        if (queue.length === 0 && samples.length <= room) {
          room -= samples.length;
          options.send(samples);
        } else {
          enqueue(samples, true);
        }
      }
      // The burst used up what could go out early: what follows is paced from now.
      refill();
      allowance = Math.min(allowance, Math.max(0, room - (heldBurst - burst)));
      if (timer === undefined && queue.length > 0) timer = setTimer(drain, tickMs);
    },
    push(samples, { keep = false } = {}) {
      if (samples.length === 0) return;
      enqueue(samples, keep);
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
