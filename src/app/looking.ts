import { basename } from "node:path";
import type { ControlHandlers } from "../control/control-server.js";
import type { FrameSource, JpegBytes } from "../core/providers.js";
import type { ActivityDetail } from "../server/activity.js";
import { takePhoto, takeStill } from "../vision/photos.js";

// An agent looking through a place's camera: the picture now, a sharp still, a photo saved as a
// file, or the picture from when the user last spoke there, for "what's this?".

/** How long the picture from when the user spoke is kept, in memory only. */
const spokeFrameMs = 60_000;

export interface LookingParts {
  frames: FrameSource;
  /** The place a device or place id names, else where the user is, else the first place. */
  placeFor: (deviceId: string | undefined) => string | undefined;
  /** Where photos are saved. */
  photos: string;
  log: (line: string, detail?: ActivityDetail) => void;
  now: () => number;
}

export interface Looking {
  /** The user spoke on the device: keeps the camera's picture there, for a minute. */
  spoke(deviceId: string | undefined): void;
  look: ControlHandlers["look"];
  photo: NonNullable<ControlHandlers["photo"]>;
}

export function createLooking(parts: LookingParts): Looking {
  const { frames, placeFor, log, now } = parts;
  /**
   * The camera's picture from when the user last spoke in each place: by the time the agent
   * looks, they may have put down what they showed.
   */
  const spokeFrames = new Map<string, { at: number; jpeg: JpegBytes }>();

  function cameraFor(deviceId: string | undefined): string {
    const camera = placeFor(deviceId);
    if (camera === undefined) {
      throw new Error("No camera is on. `varys camera on` turns on the computer's own camera.");
    }
    return camera;
  }

  return {
    spoke: (deviceId) => {
      const camera = placeFor(deviceId);
      if (camera === undefined) return;
      frames.latestFrame(camera).then(
        (jpeg) => spokeFrames.set(camera, { at: now(), jpeg }),
        // No camera there, or none sending: nothing from this time.
        () => spokeFrames.delete(camera),
      );
    },
    look: async (deviceId, options = {}) => {
      const camera = cameraFor(deviceId);
      if (options.spoke === true) {
        const kept = spokeFrames.get(camera);
        const age = kept === undefined ? undefined : now() - kept.at;
        if (kept === undefined || age === undefined || age > spokeFrameMs) {
          throw new Error(
            "Varys has no picture from when the user last spoke there in the last minute. Look without spoke for the camera's picture now.",
          );
        }
        const seconds = Math.round(age / 1000);
        return {
          jpeg: kept.jpeg,
          note: `The camera's picture from when the user last spoke, ${seconds} s ago.`,
        };
      }
      if (options.sharp === true) return takeStill(frames, camera, log);
      return { jpeg: await frames.latestFrame(camera) };
    },
    photo: async (deviceId) => {
      const photo = await takePhoto({
        frames,
        camera: cameraFor(deviceId),
        folder: parts.photos,
        log,
      });
      const size = photo.width > 0 ? ` ${photo.width}×${photo.height}` : "";
      log(`saved a${size} photo: ${basename(photo.path)}`);
      const { preview, instead, ...saved } = photo;
      return {
        ...saved,
        preview: Buffer.from(preview).toString("base64"),
        instead,
      };
    },
  };
}
