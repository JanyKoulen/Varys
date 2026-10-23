import type { AudioPeer, CallAudio } from "../../src/sensors/call-audio.js";

/** An audio call that the test drives: it takes frames when told to and hears what it's given. */
export function createFakePeer() {
  let audio: CallAudio | undefined;
  const closeHandlers = new Set<() => void>();
  let closed = false;

  const peer = {
    start(given: CallAudio) {
      audio = given;
    },
    onClose(handler: () => void) {
      closeHandlers.add(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const handler of closeHandlers) handler();
    },
    get started() {
      return audio !== undefined;
    },
    get closed() {
      return closed;
    },
    /** Takes `count` frames, as the call does every 20 ms, joined into one run of samples. */
    pull(count = 1): Int16Array {
      if (audio === undefined) throw new Error("The call has not started");
      const frames = Array.from({ length: count }, () => audio?.nextFrame() ?? new Int16Array(0));
      const joined = new Int16Array(frames.reduce((total, frame) => total + frame.length, 0));
      let offset = 0;
      for (const frame of frames) {
        joined.set(frame, offset);
        offset += frame.length;
      }
      return joined;
    },
    /** The device's microphone hears 48 kHz audio. */
    hear(samples: Int16Array) {
      audio?.heard(samples);
    },
  } satisfies AudioPeer & Record<string, unknown>;
  return peer;
}

export type FakePeer = ReturnType<typeof createFakePeer>;
