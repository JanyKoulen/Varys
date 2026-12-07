import type { JpegBytes } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { jpegSize, MAX_DECODE_MEGAPIXELS } from "../sensors/jpeg-size.js";
import {
  type DecodeLimits,
  decodeJpeg,
  downscaleJpeg,
  encodeJpeg,
  fitWithin,
  resizeRgb,
  type Shrunk,
} from "./image.js";
import { thumbnail } from "./key-frames.js";

// The work of the picture thread (pictures.ts): a JPEG decoded and made into the tiny grey
// picture watches and waits compare (key-frames.ts), and made smaller when it is too big to send
// an agent; or a photo or frame made smaller to hand on. These are the messages between the two.

export interface LookOptions {
  /** How big a picture may be decoded; a camera's frames keep the default limits. */
  limits?: DecodeLimits;
  /** A picture longer than `side` on its long side is also given back that size. */
  fit?: { side: number; quality: number };
}

export type PictureRequest =
  | ({ id: number; jpeg: JpegBytes } & LookOptions)
  | { id: number; jpeg: JpegBytes; shrink: { side: number; quality: number } };

/** What Varys makes of a picture. */
export interface PictureLook {
  /** The picture as 32 x 18 grey values, as `thumbnail` makes it. */
  thumb: Float32Array;
  /** The picture made to fit, when `fit` asked and it was bigger. */
  smaller?: Uint8Array;
}

export type PictureAnswer =
  | ({ id: number } & PictureLook)
  | { id: number; shrunk: Shrunk }
  | { id: number; error: string };

/** The side of a message channel the picture thread answers on. */
export interface PicturePort {
  postMessage(message: PictureAnswer): void;
  on(event: "message", handler: (request: PictureRequest) => void): void;
}

/** Decodes a JPEG and makes its tiny grey picture; throws when it doesn't decode, saying why. */
export function lookAtPicture(jpeg: JpegBytes, options: LookOptions = {}): PictureLook {
  const most = options.limits?.maxMegapixels ?? MAX_DECODE_MEGAPIXELS;
  const size = jpegSize(jpeg);
  if (size !== undefined && (size.width * size.height) / 1e6 > most) {
    throw new Error(
      `the picture is ${size.width} × ${size.height}, more than the ${most} megapixels Varys can look at`,
    );
  }
  const image = decodeJpeg(jpeg, options.limits);
  const fit = options.fit;
  if (fit === undefined || Math.max(image.width, image.height) <= fit.side) {
    return { thumb: thumbnail(image) };
  }
  const { width, height } = fitWithin(image.width, image.height, fit.side, fit.side);
  const small = resizeRgb(image, width, height);
  return { thumb: thumbnail(small), smaller: encodeJpeg(small, fit.quality) };
}

/** Answers each picture it is sent, or says why it couldn't. */
export function servePictures(port: PicturePort): void {
  port.on("message", (request) => {
    try {
      if ("shrink" in request) {
        const { side, quality } = request.shrink;
        port.postMessage({ id: request.id, shrunk: downscaleJpeg(request.jpeg, side, quality) });
        return;
      }
      const { id, jpeg, ...options } = request;
      port.postMessage({ id, ...lookAtPicture(jpeg, options) });
    } catch (error) {
      port.postMessage({ id: request.id, error: errorMessage(error) });
    }
  });
}
