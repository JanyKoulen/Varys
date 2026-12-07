import type { JpegBytes } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { decodeJpeg } from "./image.js";
import { thumbnail } from "./key-frames.js";

// The work of the picture thread (pictures.ts): a JPEG decoded and made into the tiny grey
// picture watches and waits compare (key-frames.ts). These are the messages between the two.

export interface PictureRequest {
  id: number;
  jpeg: JpegBytes;
}

/** What Varys makes of a picture. */
export interface PictureLook {
  /** The picture as 32 x 18 grey values, as `thumbnail` makes it. */
  thumb: Float32Array;
}

export type PictureAnswer = ({ id: number } & PictureLook) | { id: number; error: string };

/** The side of a message channel the picture thread answers on. */
export interface PicturePort {
  postMessage(message: PictureAnswer): void;
  on(event: "message", handler: (request: PictureRequest) => void): void;
}

/** Decodes a JPEG and makes its tiny grey picture; throws when it doesn't decode. */
export function lookAtPicture(jpeg: JpegBytes): PictureLook {
  return { thumb: thumbnail(decodeJpeg(jpeg)) };
}

/** Answers each picture it is sent, or says why it couldn't. */
export function servePictures(port: PicturePort): void {
  port.on("message", (request) => {
    try {
      port.postMessage({ id: request.id, ...lookAtPicture(request.jpeg) });
    } catch (error) {
      port.postMessage({ id: request.id, error: errorMessage(error) });
    }
  });
}
