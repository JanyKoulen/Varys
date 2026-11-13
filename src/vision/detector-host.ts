import type { SeenFace, SeenObject } from "../core/index.js";
import { type FaceModels, seeFaces } from "./faces.js";
import { decodeJpeg } from "./image.js";
import { brightness } from "./lights.js";
import type { ModelRunner } from "./onnx.js";
import { objectReportScore, personScore, seenObjects, toModelInput } from "./rf-detr.js";

// The person check runs in its own thread: decoding a frame, preparing it and running the
// model take a few hundred milliseconds, and on Varys's main thread that would hold up its
// voice. These are the messages between the two.

export interface DetectorRequest {
  id: number;
  frame: Uint8Array;
}

export type DetectorMessage =
  | { ready: true; facesOff?: string }
  | { failed: string }
  | { closed: true }
  | { id: number; score: number; brightness: number; objects: SeenObject[]; faces?: SeenFace[] }
  | { id: number; error: string };

/** The side of a message channel the detector thread answers on. */
export interface DetectorPort {
  postMessage(message: DetectorMessage): void;
  on(event: "message", handler: (message: DetectorRequest | { close: true }) => void): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Faces are looked for only in frames that score at least this for a person. */
export const faceCheckScore = 0.3;

/**
 * Loads the model and answers each frame with its person score, the other things in it and its
 * brightness, and with the faces in it when `loadFaces` is given and someone may be in view. Without the face models the
 * person check still works.
 */
export function serveDetector(
  port: DetectorPort,
  load: () => Promise<ModelRunner>,
  loadFaces?: () => Promise<FaceModels>,
): void {
  const runner = load();
  const faces = loadFaces?.();
  // Its failure is reported once, in the ready message.
  faces?.catch(() => {});
  runner.then(
    async () => {
      let facesOff: string | undefined;
      if (faces !== undefined) {
        try {
          await faces;
        } catch (error) {
          facesOff = messageOf(error);
        }
      }
      port.postMessage({ ready: true, ...(facesOff === undefined ? {} : { facesOff }) });
    },
    (error) => port.postMessage({ failed: messageOf(error) }),
  );
  port.on("message", async (request) => {
    if ("close" in request) {
      try {
        await (await runner).close();
        const models = await faces?.catch(() => undefined);
        await models?.detector.close();
        await models?.embedder.close();
      } catch {
        // Closing is best effort; the thread ends either way.
      }
      port.postMessage({ closed: true });
      return;
    }
    try {
      const image = decodeJpeg(request.frame);
      const outputs = await (await runner).run(toModelInput(image));
      const score = personScore(outputs);
      const models = score >= faceCheckScore ? await faces?.catch(() => undefined) : undefined;
      // A face check that fails leaves the person check as it was.
      const seen =
        models === undefined ? undefined : await seeFaces(image, models).catch(() => undefined);
      port.postMessage({
        id: request.id,
        score,
        objects: seenObjects(outputs, objectReportScore),
        brightness: brightness(image),
        ...(seen === undefined ? {} : { faces: seen }),
      });
    } catch (error) {
      port.postMessage({ id: request.id, error: messageOf(error) });
    }
  });
}
