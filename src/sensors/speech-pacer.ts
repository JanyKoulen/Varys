import { CALL_SAMPLE_RATE, type CallAudio, FRAME_SAMPLES } from "./call-audio.js";

// For a device that plays whatever it is sent, with a small buffer of its own: the computer's
// own speaker, or a small board on the network. Varys's audio is taken in real time, as a call
// takes it, and only the stretches with speech in them are handed on.

const FRAME_MS = (FRAME_SAMPLES * 1000) / CALL_SAMPLE_RATE;
const TICK_MS = 10;
/**
 * Each time Varys starts talking after a pause, the device gets this much silence first: a
 * cushion that rides out a busy moment in Varys or on the network without a break in its voice.
 */
export const LEAD_SAMPLES = (CALL_SAMPLE_RATE * 120) / 1000;
/**
 * After this much silence nothing more is handed on until Varys talks again. The device runs
 * dry and starts afresh next time, so its clock and Varys's never drift apart over a long day,
 * and a quiet device costs nothing on the network.
 */
export const QUIET_FRAMES = 500 / FRAME_MS;
/** Further behind than this (a stalled event loop), the pacer skips ahead instead of bursting. */
const MAX_CATCH_UP_FRAMES = 10;

function isSilent(frame: Int16Array): boolean {
  for (const sample of frame) if (sample !== 0) return false;
  return true;
}

/**
 * Takes a 20 ms frame from the call every 20 ms and calls `send` with what should be played
 * now, 48 kHz mono: speech, a lead of silence before it and the pauses inside it. Returns a
 * function that stops it.
 */
export function startSpeechPacer(options: {
  call: CallAudio;
  send: (samples: Int16Array) => void;
  now?: () => number;
}): () => void {
  const { call, send } = options;
  // A clock that only goes forward: setting the computer's clock back mustn't hold up speech.
  const now = options.now ?? (() => performance.now());
  const clock = now();
  let pulled = 0;
  let quiet = 0;
  // Whether the device is being sent audio, as opposed to resting in a pause.
  let sending = false;
  const pacer = setInterval(() => {
    const due = Math.floor((now() - clock) / FRAME_MS);
    if (due - pulled > MAX_CATCH_UP_FRAMES) pulled = due - 1;
    const frames: Int16Array[] = [];
    while (pulled < due) {
      pulled += 1;
      const frame = call.nextFrame();
      if (isSilent(frame)) {
        quiet += 1;
        if (quiet > QUIET_FRAMES) sending = false;
        if (!sending) continue;
      } else {
        quiet = 0;
        if (!sending) frames.push(new Int16Array(LEAD_SAMPLES));
        sending = true;
      }
      frames.push(frame);
    }
    if (frames.length === 0) return;
    const joined = new Int16Array(frames.reduce((total, frame) => total + frame.length, 0));
    let offset = 0;
    for (const frame of frames) {
      joined.set(frame, offset);
      offset += frame.length;
    }
    send(joined);
  }, TICK_MS);
  pacer.unref?.();
  return () => clearInterval(pacer);
}
