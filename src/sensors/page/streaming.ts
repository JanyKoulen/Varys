import { encodeAudio, encodeFrame } from "../binary";
import { captureFrames } from "./camera";
import type { SensorLink } from "./link";
import { captureMicrophone } from "./microphone";
import { keepScreenAwake } from "./wake-lock";

/** Frames are skipped while this much data is still waiting to go out. */
const FRAME_BACKLOG_BYTES = 256 * 1024;

export interface CaptureStatus {
  camera: boolean;
  microphone: boolean;
}

export interface StreamingOptions {
  context: AudioContext;
  cameraId?: string;
  microphoneId?: string;
  /** Visible element that shows the camera; frames are taken from it. */
  preview: HTMLVideoElement;
  /** Hold a Screen Wake Lock while streaming. Phones need it; a computer usually doesn't. */
  keepAwake: boolean;
  onStatus(status: CaptureStatus): void;
  onError(message: string): void;
}

export interface Streaming {
  readonly status: CaptureStatus;
  stop(): void;
}

/** A chosen device wins; otherwise `fallback` (e.g. the front camera) is a preference. */
function deviceConstraint(
  id: string | undefined,
  base: MediaTrackConstraints,
  fallback: MediaTrackConstraints = {},
): MediaTrackConstraints {
  return id === undefined ? { ...base, ...fallback } : { ...base, deviceId: { exact: id } };
}

/** Starts camera and microphone and streams both over `link` until stopped. */
export async function startStreaming(
  link: SensorLink,
  options: StreamingOptions,
): Promise<Streaming> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: deviceConstraint(
      options.cameraId,
      { width: { ideal: 1280 }, height: { ideal: 720 } },
      // The page faces the room so the user sees it is live; so does the front camera.
      { facingMode: "user" },
    ),
    audio: deviceConstraint(options.microphoneId, {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }),
  });

  const status: CaptureStatus = {
    camera: stream.getVideoTracks().length > 0,
    microphone: stream.getAudioTracks().length > 0,
  };
  const report = () => {
    options.onStatus({ ...status });
    link.send({ type: "status", ...status });
  };

  const stopFrames = captureFrames(options.preview, stream, (jpeg) => {
    if (link.bufferedAmount() < FRAME_BACKLOG_BYTES) link.sendBinary(encodeFrame(jpeg));
  });
  let stopMicrophone: () => void = () => {};
  try {
    stopMicrophone = await captureMicrophone(options.context, stream, (samples) => {
      link.sendBinary(encodeAudio(samples));
    });
  } catch (error) {
    status.microphone = false;
    options.onError(`Microphone unavailable: ${error instanceof Error ? error.message : error}`);
  }
  const screen = options.keepAwake ? keepScreenAwake(options.onError) : undefined;

  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => {
      if (track.kind === "video") status.camera = false;
      if (track.kind === "audio") status.microphone = false;
      report();
    });
  }
  report();

  return {
    get status() {
      return { ...status };
    },
    stop() {
      stopFrames();
      stopMicrophone();
      screen?.release();
      for (const track of stream.getTracks()) track.stop();
      status.camera = false;
      status.microphone = false;
      report();
    },
  };
}
