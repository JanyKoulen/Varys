/**
 * How many stills are being taken. A camera switched to another size shows black, then a
 * picture that brightens over a second or so as it sets its exposure again: frames aren't sent
 * meanwhile, so Varys doesn't take it for the light going off and on.
 */
let framesPaused = 0;

function pauseFrames<T>(work: Promise<T>): Promise<T> {
  framesPaused += 1;
  return work.finally(() => {
    framesPaused -= 1;
  });
}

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
    if (
      busy ||
      framesPaused > 0 ||
      context === null ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return;
    }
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

/** A full-quality photo and a smaller copy of it to look at, both JPEG. */
export interface Still {
  photo: Uint8Array<ArrayBuffer>;
  preview: Uint8Array<ArrayBuffer>;
}

/** The preview's longest side: enough for a model to see what is in the picture. */
const PREVIEW_SIZE = 1024;
const PHOTO_QUALITY = 0.92;
const PREVIEW_QUALITY = 0.8;
/** Browsers can't draw much more than this on one canvas (iOS Safari: 16.7 megapixels). */
const MAX_PHOTO_SIDE = 4096;
const MAX_PHOTO_PIXELS = 16_000_000;
/** How long the camera gets for each step: its own photo, or switching the video to full size. */
const STEP_MS = 4000;
/**
 * After switching size, how long the camera gets to set its exposure again. A Mac's camera
 * shows black at first and takes about a second and a half to come back to full brightness.
 */
const SETTLE_MS = 3000;
/** It is never taken as settled sooner than this after the switch. */
const MIN_SETTLE_MS = 800;
const SETTLE_CHECK_MS = 100;
/** How many checks in a row the brightness must hold still for. */
const STEADY_CHECKS = 3;

/** Something a picture can be drawn from, at its own size. */
interface Picture {
  image: CanvasImageSource;
  width: number;
  height: number;
  close(): void;
}

/** Chrome's ImageCapture: a camera's own photo, at the sensor's full size. Not every browser has it. */
interface PhotoCamera {
  takePhoto(settings?: { imageWidth?: number; imageHeight?: number }): Promise<Blob>;
  getPhotoCapabilities(): Promise<{
    imageWidth?: { max?: number };
    imageHeight?: { max?: number };
  }>;
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const area = (video: HTMLVideoElement) => video.videoWidth * video.videoHeight;

/** The largest picture the camera's video can give, within what a canvas can hold. */
function largestVideo(track: MediaStreamTrack | undefined): { width: number; height: number } {
  const most = track?.getCapabilities?.();
  return {
    width: Math.min(most?.width?.max ?? 0, MAX_PHOTO_SIDE),
    height: Math.min(most?.height?.max ?? 0, MAX_PHOTO_SIDE),
  };
}

/**
 * The camera's own photo, where the browser can take one larger than the video can give (e.g.
 * Chrome on Android, at the sensor's full size). Undefined where it can't, or it failed.
 */
async function cameraPhoto(
  video: HTMLVideoElement,
  track: MediaStreamTrack,
): Promise<Picture | undefined> {
  const ImageCapture = (
    globalThis as { ImageCapture?: new (track: MediaStreamTrack) => PhotoCamera }
  ).ImageCapture;
  if (ImageCapture === undefined) return undefined;
  try {
    const camera = new ImageCapture(track);
    const capabilities = await within(camera.getPhotoCapabilities(), STEP_MS, "The camera");
    // A 50-megapixel sensor's full photo is more than a phone's browser can draw.
    const wanted = sizeWithin(
      capabilities.imageWidth?.max ?? 0,
      capabilities.imageHeight?.max ?? 0,
      MAX_PHOTO_SIDE,
      MAX_PHOTO_PIXELS,
    );
    const biggest = largestVideo(track);
    // A webcam's "photo" is often just its video frame; the video at full size is then as good.
    if (wanted.width * wanted.height <= Math.max(biggest.width * biggest.height, area(video))) {
      return undefined;
    }
    const blob = await within(
      camera.takePhoto({ imageWidth: wanted.width, imageHeight: wanted.height }),
      STEP_MS,
      "The photo",
    );
    // Turned the way the camera says it was held.
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width * bitmap.height <= area(video)) {
      bitmap.close();
      return undefined;
    }
    return {
      image: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  } catch {
    return undefined;
  }
}

/** The video's mean brightness, 0 to 255, from a small copy of its picture. */
function brightness(video: HTMLVideoElement, canvas: HTMLCanvasElement): number | undefined {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return undefined;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum += 0.299 * (data[i] ?? 0) + 0.587 * (data[i + 1] ?? 0) + 0.114 * (data[i + 2] ?? 0);
  }
  return sum / (data.length / 4);
}

/**
 * Resolves once the picture's brightness has held still for a few checks, as the camera has set
 * its exposure again after switching size, or after `ms`.
 */
export async function settled(video: HTMLVideoElement, ms = SETTLE_MS): Promise<void> {
  const start = Date.now();
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 18;
  let last: number | undefined;
  let steady = 0;
  while (Date.now() - start < ms) {
    await pause(SETTLE_CHECK_MS);
    const now = brightness(video, canvas);
    const still =
      now !== undefined && last !== undefined && Math.abs(now - last) <= Math.max(1, now * 0.02);
    steady = still ? steady + 1 : 0;
    last = now;
    if (steady >= STEADY_CHECKS && Date.now() - start >= MIN_SETTLE_MS) return;
  }
}

/**
 * Resolves once the video shows as many pixels as its track now gives, or after `ms`. Compared
 * by area: a phone held upright shows the camera's picture turned.
 */
async function resized(video: HTMLVideoElement, pixels: number, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (area(video) < pixels && Date.now() < until) await pause(50);
  // One more frame, so the picture drawn is the new one at the new size.
  await pause(100);
}

/**
 * The video's own picture, at the largest size the camera gives: it switches up for a moment
 * if it can do better than what it streams, and back afterwards.
 */
async function videoPicture(
  video: HTMLVideoElement,
  track: MediaStreamTrack | undefined,
): Promise<Picture> {
  const before = track?.getConstraints();
  let switched = false;
  try {
    const { width, height } = largestVideo(track);
    if (track !== undefined && width * height > area(video)) {
      switched = true;
      await within(
        track.applyConstraints({ ...before, width: { ideal: width }, height: { ideal: height } }),
        STEP_MS,
        "The camera",
      );
      const now = track.getSettings();
      const pixels = (now.width ?? 0) * (now.height ?? 0);
      if (pixels > area(video)) await resized(video, pixels, STEP_MS);
      // Drawn straight after the switch, the picture is black or far too dark.
      await settled(video);
    }
  } catch {
    // The picture at the size it streams is still a picture.
  }
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0) {
    throw new Error("The camera shows no picture yet");
  }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  drawOn(canvas, video);
  if (switched && track !== undefined && before !== undefined) {
    // Switching back darkens the picture again for a moment; frames wait until it is bright.
    void pauseFrames(
      track
        .applyConstraints(before)
        .then(() => settled(video))
        .catch(() => {
          // Streaming at the larger size works too; frames are made smaller before they are sent.
        }),
    );
  }
  return {
    image: canvas,
    width: canvas.width,
    height: canvas.height,
    close() {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

function drawOn(canvas: HTMLCanvasElement, image: CanvasImageSource): void {
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("The browser can't draw the picture");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

function jpegOf(picture: Picture, width: number, height: number, quality: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  drawOn(canvas, picture.image);
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        canvas.width = 0;
        canvas.height = 0;
        if (blob === null) reject(new Error("The browser couldn't make a JPEG"));
        else blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), reject);
      },
      "image/jpeg",
      quality,
    );
  });
}

/** The largest size with the same shape within `side` and `pixels`, never larger. */
function sizeWithin(
  width: number,
  height: number,
  side: number,
  pixels = Number.POSITIVE_INFINITY,
) {
  const scale = Math.min(1, side / width, side / height, Math.sqrt(pixels / (width * height)));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Takes one full-quality photo: the camera's own photo where the browser can take one, else the
 * video at the largest size the camera gives. Both it and its preview fit in `maxBytes`. The
 * preview blinks so whoever is in front of the camera sees a photo was taken.
 */
export async function takeStill(
  video: HTMLVideoElement,
  track: MediaStreamTrack | undefined,
  maxBytes: number,
): Promise<Still> {
  const picture = await pauseFrames(
    (async () =>
      (track === undefined ? undefined : await cameraPhoto(video, track)) ??
      (await videoPicture(video, track)))(),
  );
  try {
    video.animate?.([{ opacity: 0.2 }, { opacity: 1 }], { duration: 300 });
    const small = sizeWithin(picture.width, picture.height, PREVIEW_SIZE);
    const preview = await jpegOf(picture, small.width, small.height, PREVIEW_QUALITY);
    let size = sizeWithin(picture.width, picture.height, MAX_PHOTO_SIDE, MAX_PHOTO_PIXELS);
    // A picture too large to send is sent smaller rather than not at all.
    for (let tries = 0; tries < 5; tries++) {
      const photo = await jpegOf(picture, size.width, size.height, PHOTO_QUALITY);
      if (photo.byteLength + preview.byteLength <= maxBytes) return { photo, preview };
      size = sizeWithin(
        size.width,
        size.height,
        Math.round(Math.max(size.width, size.height) * 0.75),
      );
    }
    throw new Error("The photo is too large to send");
  } finally {
    picture.close();
  }
}
