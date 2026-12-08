import { z } from "zod";
import { parseKnownSettings } from "../core/known-settings.js";

// The `vision` section of ~/.varys/config.json. Each provider is one variant of a union, with
// its own options.
const rfDetrNano = z
  .object({
    provider: z.literal("rf-detr-nano"),
    /** int8 is a quarter of the download and scores within a few points of fp32. */
    model: z.enum(["int8", "fp32"]).default("int8"),
    /** Minimum person score that counts as a detection. */
    threshold: z.number().min(0).max(1).default(0.5),
    threads: z.number().int().min(1).max(16).default(2),
  })
  .strict();

const detectorConfigSchema = z.discriminatedUnion("provider", [rfDetrNano]);

const presenceConfigSchema = z
  .object({
    /** Frames checked per second on each camera; once someone is in view, one a second. */
    framesPerSecond: z.number().min(0.2).max(10).default(3),
    /** Consecutive frames with a person before person_entered. */
    enterFrames: z.number().int().min(1).max(50).default(3),
    /** Consecutive frames without a person before person_left can fire. */
    leaveFrames: z.number().int().min(1).max(50).default(3),
    /** Seconds the room must look empty before person_left. */
    leaveAfterSeconds: z.number().min(1).max(3600).default(10),
  })
  .strict();

// Everyday things besides people, e.g. a cat, a car or a cup, found by the same detector.
const objectsConfigSchema = z
  .object({
    /** Minimum score a thing needs in a frame to count as seen there. */
    threshold: z.number().min(0.3).max(0.95).default(0.5),
    /** Seconds no frame may show a thing before it counts as gone. */
    goneAfterSeconds: z.number().min(1).max(3600).default(10),
  })
  .strict();

// How a routine with attach_frame gets to see the camera. "agent" saves a downscaled frame
// in the agent's working folder for the coding agent to open itself.
const agentLook = z
  .object({
    provider: z.literal("agent"),
    /** Longest side of the saved frame in pixels. */
    maxSize: z.number().int().min(64).max(2048).default(1024),
    quality: z.number().int().min(30).max(95).default(80),
  })
  .strict();

const lookConfigSchema = z.discriminatedUnion("provider", [agentLook]);

// Telling the user from other people by face. Varys learns the face from the times the user's
// voice is heard while one face is in view, and keeps only numbers for it, never a picture.
const facesConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
  })
  .strict();

const visionConfigSchema = z
  .object({
    detector: detectorConfigSchema.prefault({ provider: "rf-detr-nano" }),
    presence: presenceConfigSchema.prefault({}),
    objects: objectsConfigSchema.prefault({}),
    faces: facesConfigSchema.prefault({}),
    look: lookConfigSchema.prefault({ provider: "agent" }),
  })
  .strict();

export type DetectorConfig = z.infer<typeof detectorConfigSchema>;
export type PresenceConfig = z.infer<typeof presenceConfigSchema>;
export type LookConfig = z.infer<typeof lookConfigSchema>;
export type VisionConfig = z.infer<typeof visionConfigSchema>;

/** config.json's "vision" section; a setting it doesn't know is left out and named to `ignore`. */
export function parseVisionConfig(
  raw: unknown = {},
  ignore?: (setting: string) => void,
): VisionConfig {
  const { result, ignored } = parseKnownSettings(visionConfigSchema, raw);
  for (const setting of ignored) ignore?.(setting);
  if (!result.success) {
    throw new Error(`config.json's "vision" has problems:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
