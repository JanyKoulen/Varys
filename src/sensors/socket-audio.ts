import { defined } from "../core/defined.js";
import { type AudioPeer, CALL_SAMPLE_RATE, type CallAudio } from "./call-audio.js";
import { createResampler, floatToPcm16, pcm16ToChannels } from "./pcm.js";
import { startSpeechPacer } from "./speech-pacer.js";

// Audio for a device that can't make a WebRTC call, such as a small board with a microphone and
// a speaker: plain PCM over its sensor socket, both ways, at the rate it asked for. See
// docs/devices.md.

/** What the device said about its audio when it started sending it. */
interface SocketAudioSettings {
  /** Samples per second, both ways. */
  sampleRate: number;
  /** Whether it plays Varys's speech; a device with only a microphone is sent nothing. */
  speaker: boolean;
  /** Whether its microphone is kept from hearing its own speaker. */
  echoCancelling: boolean;
}

export interface SocketAudioOptions extends SocketAudioSettings {
  /** Sends one piece of Varys's speech, PCM16 mono at the device's rate. */
  send: (samples: Int16Array) => void;
  /**
   * How much audio, in seconds, is still waiting to go out on the connection. Past half a
   * second the device can't keep up, and speech is dropped rather than piled up.
   */
  backlog?: () => number;
  now?: () => number;
}

export type SocketAudioPeer = AudioPeer & {
  readonly echoCancelling: boolean;
  /** Audio the device's microphone heard, PCM16 mono at its rate. */
  hear(samples: Int16Array): void;
};

const MAX_BACKLOG_SECONDS = 0.5;

function mono(samples: Int16Array): Float32Array {
  return pcm16ToChannels(samples, 1)[0] ?? new Float32Array(0);
}

export function createSocketAudioPeer(options: SocketAudioOptions): SocketAudioPeer {
  const closeHandlers = new Set<() => void>();
  const fromDevice = createResampler(options.sampleRate, CALL_SAMPLE_RATE);
  const toDevice = createResampler(CALL_SAMPLE_RATE, options.sampleRate);
  let call: CallAudio | undefined;
  let stopPacer: (() => void) | undefined;
  let closed = false;

  return {
    echoCancelling: options.echoCancelling,
    start(audio) {
      if (closed) return;
      call = audio;
      stopPacer = startSpeechPacer({
        call: audio,
        ...defined({ now: options.now }),
        send: (samples) => {
          if (!options.speaker || closed) return;
          if ((options.backlog?.() ?? 0) > MAX_BACKLOG_SECONDS) return;
          const converted = floatToPcm16(toDevice(mono(samples)));
          if (converted.length > 0) options.send(converted);
        },
      });
    },
    hear(samples) {
      if (closed || call === undefined) return;
      const converted = floatToPcm16(fromDevice(mono(samples)));
      if (converted.length > 0) call.heard(converted);
    },
    onClose(handler) {
      closeHandlers.add(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      stopPacer?.();
      for (const handler of closeHandlers) handler();
    },
  };
}
