export interface FrameCaptureOptions {
  intervalMs?: number;
  maxWidth?: number;
  quality?: number;
}

/**
 * Shows the camera in `video` and grabs a downscaled JPEG from it every `intervalMs`.
 * The element must be visible on the page: iOS Safari pauses muted videos that are not on
 * screen, and frames drawn from a paused video repeat the same (often black) picture.
 * Returns a stop function.
 */
export function captureFrames(
  video: HTMLVideoElement,
  stream: MediaStream,
  onFrame: (jpeg: Uint8Array) => void,
  { intervalMs = 333, maxWidth = 640, quality = 0.7 }: FrameCaptureOptions = {},
): () => void {
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  const [track] = stream.getVideoTracks();
  // A front camera preview reads more naturally mirrored; the frames sent stay unmirrored.
  video.classList.toggle("mirrored", track?.getSettings().facingMode === "user");
  video.hidden = false;
  video.play().catch(() => {
    // Autoplay can be refused before the first user gesture; frames start once it plays.
  });
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  let busy = false;

  const timer = setInterval(() => {
    if (busy || context === null || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const scale = Math.min(1, maxWidth / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    busy = true;
    canvas.toBlob(
      (blob) => {
        if (blob === null) {
          busy = false;
          return;
        }
        blob.arrayBuffer().then(
          (buffer) => {
            busy = false;
            onFrame(new Uint8Array(buffer));
          },
          () => {
            busy = false;
          },
        );
      },
      "image/jpeg",
      quality,
    );
  }, intervalMs);

  return () => {
    clearInterval(timer);
    video.pause();
    video.srcObject = null;
    video.hidden = true;
  };
}
