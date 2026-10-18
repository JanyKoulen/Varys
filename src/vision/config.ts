import { z } from "zod";

// The `vision` section of ~/.varys/config.json. Each provider is one variant of
// the union, so cloud providers can be added later with their own options.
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

export const detectorConfigSchema = z.discriminatedUnion("provider", [rfDetrNano]);

export const visionConfigSchema = z
  .object({
    detector: detectorConfigSchema.prefault({ provider: "rf-detr-nano" }),
  })
  .strict();

export type DetectorConfig = z.infer<typeof detectorConfigSchema>;
export type VisionConfig = z.infer<typeof visionConfigSchema>;

export function parseVisionConfig(raw: unknown = {}): VisionConfig {
  const result = visionConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid vision config:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
