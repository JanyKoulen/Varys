export interface FrameCaptureOptions {
  intervalMs?: number;
  maxWidth?: number;
  quality?: number;
}

/** Grabs a downscaled JPEG from the video track every `intervalMs`. Returns a stop function. */
export function captureFrames(
  stream: MediaStream,
  onFrame: (jpeg: Uint8Array) => void,
  { intervalMs = 500, maxWidth = 640, quality = 0.7 }: FrameCaptureOptions = {},
): () => void {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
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
  };
}
