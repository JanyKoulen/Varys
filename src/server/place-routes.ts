import type { AudioSink, FrameSource } from "../core/providers.js";
import type { FrameStats, SpeakingSignal } from "../sensors/hub.js";

// A place id reaches a device as a device id would: what is played in a place goes to its
// speaker, its frames come from its camera, and whether Varys speaks there is whether its speaker
// does, whichever devices those are right now. A device id still reaches that device directly.

export interface PlaceRoutesOptions {
  /** The device a place or device id reaches for a role now: a device id reaches itself. */
  device: (id: string, role: "camera" | "speaker") => string | undefined;
  /** The error for a place with no device on for the role. */
  missing: (id: string, role: "camera" | "speaker") => Error;
  /** The places whose speaker is the device, as they are when each is reached. */
  placesSpeakingOn: (deviceId: string) => Iterable<string>;
  /** A place's own speaker, when it plays something else and Varys speaks elsewhere meanwhile. */
  playingElsewhere: (id: string) => string | undefined;
  frames: FrameSource;
  speakers: AudioSink;
  speaking: SpeakingSignal;
  frameStats: (deviceId: string) => FrameStats | undefined;
}

export interface PlaceRoutes {
  frames: FrameSource;
  speakers: AudioSink;
  speaking: SpeakingSignal;
  frameStats(id: string): FrameStats | undefined;
}

export function placeRoutes(options: PlaceRoutesOptions): PlaceRoutes {
  const { device: roleDevice, missing } = options;
  return {
    frames: {
      async latestFrame(id) {
        const camera = roleDevice(id, "camera");
        if (camera === undefined) throw missing(id, "camera");
        return options.frames.latestFrame(camera);
      },
      async takePhoto(id) {
        const camera = roleDevice(id, "camera");
        if (camera === undefined) throw missing(id, "camera");
        return options.frames.takePhoto?.(camera);
      },
    },
    speakers: {
      async play(id, audio, signal) {
        const speaker = roleDevice(id, "speaker");
        if (speaker === undefined) throw missing(id, "speaker");
        return options.speakers.play(speaker, audio, signal);
      },
      playsLines(id) {
        const speaker = roleDevice(id, "speaker");
        return speaker !== undefined && options.speakers.playsLines?.(speaker) === true;
      },
    },
    speaking: {
      isSpeaking(id) {
        const speaker = roleDevice(id, "speaker");
        return speaker !== undefined && options.speaking.isSpeaking(speaker);
      },
      duck(id, ducked) {
        const speaker = roleDevice(id, "speaker");
        if (speaker !== undefined) options.speaking.duck(speaker, ducked);
      },
      quieter(id, on) {
        const speaker = roleDevice(id, "speaker");
        if (speaker !== undefined) options.speaking.quieter(speaker, on);
        // The music on the place's own speaker, while Varys speaks elsewhere, goes down too.
        const playing = options.playingElsewhere(id);
        if (playing !== undefined) options.speaking.quieter(playing, on);
      },
      onSpeaking(handler) {
        return options.speaking.onSpeaking((deviceId, speaking) => {
          handler(deviceId, speaking);
          for (const place of options.placesSpeakingOn(deviceId)) handler(place, speaking);
        });
      },
    },
    frameStats(id) {
      const camera = roleDevice(id, "camera");
      return camera === undefined ? undefined : options.frameStats(camera);
    },
  };
}
