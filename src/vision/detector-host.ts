import { defined } from "../core/defined.js";
import type { SeenFace, SeenObject } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { type FaceModels, seeFaces } from "./faces.js";
import { decodeJpeg } from "./image.js";
import { brightness } from "./lights.js";
import { type GreyCells, greyCells, moved } from "./motion.js";
import type { ModelRunner } from "./onnx.js";
import { objectReportScore, personScore, seenObjects, toModelInput } from "./rf-detr.js";

// The person check runs in its own thread: decoding a frame, preparing it and running the
// model take a few hundred milliseconds, and on Varys's main thread that would hold up its
// voice. These are the messages between the two.

export interface DetectorRequest {
  id: number;
  frame: Uint8Array;
  /** The camera it came from, so a still, empty room there isn't checked again and again. */
  camera?: string;
}

export type DetectorMessage =
  | { ready: true; facesOff?: string }
  | { failed: string }
  | { closed: true }
  | {
      id: number;
      score: number;
      brightness: number;
      objects: SeenObject[];
      faces?: SeenFace[];
      /** Nothing moved since the camera's last check, so its answer was given again. */
      still?: boolean;
    }
  | { id: number; error: string };

/** The side of a message channel the detector thread answers on. */
export interface DetectorPort {
  postMessage(message: DetectorMessage): void;
  on(event: "message", handler: (message: DetectorRequest | { close: true }) => void): void;
}

/** Faces are looked for only in frames that score at least this for a person. */
const faceCheckScore = 0.3;

/**
 * A camera whose last check found nobody, scoring below this for a person, isn't checked again
 * while nothing in view moves: the model would only say the same. Someone coming in moves.
 * Half the lowest person bar a setting can choose leaves room for a score that wavers.
 */
export const stillBelowScore = 0.25;
/**
 * Even with nothing moving, a camera is checked again this often, as Frigate checks an object
 * that stays put every 50 frames, 10 s at its 5 frames a second.
 */
export const stillRecheckMs = 10_000;
/** Cameras remembered at once; more than any home has. */
const maxCameras = 32;

/** A camera's last check by the model, and the picture it was made on. */
interface LastCheck {
  picture: GreyCells;
  at: number;
  score: number;
  objects: SeenObject[];
}

/**
 * Loads the model and answers each frame with its person score, the other things in it and its
 * brightness, and with the faces in it when `loadFaces` is given and someone may be in view. Without the face models the
 * person check still works.
 */
export function serveDetector(
  port: DetectorPort,
  load: () => Promise<ModelRunner>,
  loadFaces?: () => Promise<FaceModels>,
  now: () => number = Date.now,
): void {
  const lastChecks = new Map<string, LastCheck>();
  /** The camera's last answer, when nobody was in view then and nothing has moved since. */
  const stillAnswer = (camera: string | undefined, picture: GreyCells): LastCheck | undefined => {
    const last = camera === undefined ? undefined : lastChecks.get(camera);
    if (last === undefined || last.score >= stillBelowScore) return undefined;
    if (now() - last.at >= stillRecheckMs || moved(last.picture, picture)) return undefined;
    return last;
  };
  const remember = (camera: string | undefined, check: LastCheck) => {
    if (camera === undefined) return;
    lastChecks.delete(camera);
    lastChecks.set(camera, check);
    if (lastChecks.size > maxCameras) lastChecks.delete(lastChecks.keys().next().value as string);
  };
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
          facesOff = errorMessage(error);
        }
      }
      port.postMessage({ ready: true, ...defined({ facesOff }) });
    },
    (error) => port.postMessage({ failed: errorMessage(error) }),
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
      const picture = greyCells(image);
      const still = stillAnswer(request.camera, picture);
      if (still !== undefined) {
        port.postMessage({
          id: request.id,
          score: still.score,
          objects: still.objects,
          brightness: brightness(image),
          still: true,
        });
        return;
      }
      const outputs = await (await runner).run(toModelInput(image));
      const score = personScore(outputs);
      const objects = seenObjects(outputs, objectReportScore);
      remember(request.camera, { picture, at: now(), score, objects });
      const models = score >= faceCheckScore ? await faces?.catch(() => undefined) : undefined;
      // A face check that fails leaves the person check as it was.
      const seen =
        models === undefined ? undefined : await seeFaces(image, models).catch(() => undefined);
      port.postMessage({
        id: request.id,
        score,
        objects,
        brightness: brightness(image),
        ...defined({ faces: seen }),
      });
    } catch (error) {
      port.postMessage({ id: request.id, error: errorMessage(error) });
    }
  });
}
