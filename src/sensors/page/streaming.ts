import { encodeFrame, encodePhoto, MAX_PHOTO_BYTES } from "../binary";
import { type Call, startCall } from "./call";
import { captureFrames, takeStill } from "./camera";
import type { SensorLink } from "./link";
import { keepScreenAwake } from "./wake-lock";

// What a paired page sends while it is on: camera frames over the WebSocket (skipped when the
// network falls behind), photos Varys asks for, and the audio call that carries the microphone to
// Varys and Varys's voice back.

/** Frames are skipped while this much data is still waiting to go out. */
const FRAME_BACKLOG_BYTES = 256 * 1024;

export interface CaptureStatus {
  camera: boolean;
  microphone: boolean;
  /** Its camera takes a full-quality photo when Varys asks. */
  photos?: boolean;
}

/** A broken call is set up again after this long. */
const REDIAL_MS = 2000;

export interface StreamingOptions {
  cameraId?: string | undefined;
  microphoneId?: string | undefined;
  /** Visible element that shows the camera; frames are taken from it. */
  preview: HTMLVideoElement;
  /** Plays Varys's voice. */
  voice: HTMLAudioElement;
  /** Hold a Screen Wake Lock while streaming. Phones need it; a computer usually doesn't. */
  keepAwake: boolean;
  onStatus(status: CaptureStatus): void;
  onError(message: string): void;
}

export interface Streaming {
  readonly status: CaptureStatus;
  /** Varys answered the audio call. */
  answered(callId: number, sdp: string): void;
  /** Sets the audio call up again, e.g. after the connection to Varys came back. */
  redial(): void;
  /** Takes the photo Varys asked for and sends it, or says why it couldn't. */
  takePhoto(photoId: number): void;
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

/**
 * Starts camera and microphone and streams both until stopped: frames over `link`, the
 * microphone and Varys's voice over an audio call.
 */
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
  status.photos = status.camera;
  const report = () => {
    options.onStatus({ ...status });
    link.send({ type: "status", ...status });
  };

  const stopFrames = captureFrames(options.preview, stream, (jpeg) => {
    if (link.bufferedAmount() < FRAME_BACKLOG_BYTES) link.sendBinary(encodeFrame(jpeg));
  });
  let call: Call | undefined;
  let redialTimer: ReturnType<typeof setTimeout> | undefined;
  const dial = () => {
    clearTimeout(redialTimer);
    call?.stop();
    call = startCall(link, {
      microphone: stream.getAudioTracks()[0],
      output: options.voice,
      onFailed() {
        clearTimeout(redialTimer);
        redialTimer = setTimeout(dial, REDIAL_MS);
      },
      onError: options.onError,
    });
  };
  dial();
  const screen = options.keepAwake ? keepScreenAwake(options.onError) : undefined;

  let photos = Promise.resolve();
  const sendPhoto = (photoId: number) =>
    takeStill(options.preview, stream.getVideoTracks()[0], MAX_PHOTO_BYTES).then(
      ({ photo, preview }) => link.sendBinary(encodePhoto(photoId, photo, preview)),
      (error: unknown) =>
        link.send({
          type: "photo-failed",
          photoId,
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 200),
        }),
    );

  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => {
      if (track.kind === "video") {
        status.camera = false;
        status.photos = false;
      }
      if (track.kind === "audio") status.microphone = false;
      report();
    });
  }
  report();

  return {
    get status() {
      return { ...status };
    },
    answered: (callId, sdp) => call?.answered(callId, sdp),
    redial: dial,
    takePhoto(photoId) {
      // One at a time: two at once would both switch the camera's size and back.
      photos = photos.then(() => sendPhoto(photoId));
    },
    stop() {
      stopFrames();
      clearTimeout(redialTimer);
      call?.stop();
      call = undefined;
      screen?.release();
      for (const track of stream.getTracks()) track.stop();
      status.camera = false;
      status.microphone = false;
      status.photos = false;
      report();
    },
  };
}
