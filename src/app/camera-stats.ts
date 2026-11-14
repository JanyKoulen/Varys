import { objectWords } from "../core/objects.js";
import type { SeenObject } from "../core/providers.js";
import type { FrameStats } from "../sensors/hub.js";

/** The bars a camera's detections are held to. */
export interface CameraBars {
  /** For a person. */
  person: number;
  /** For anything else, e.g. a cat or a cup. */
  objects: number;
}

/**
 * One verbose line per camera, e.g. "Kitchen phone: 3.0 frames/s, 360x640, person score 0.07
 * (needs 0.50), also sees a cup (0.71), 2 chairs (0.64)".
 */
export function describeCamera(
  name: string,
  stats: FrameStats,
  detection: { score: number; objects?: readonly SeenObject[] } | undefined,
  bars: CameraBars,
): string {
  const parts = [`${stats.framesPerSecond.toFixed(1)} frames/s`];
  if (stats.repeatedPerSecond > 0) {
    parts[0] += ` (${stats.repeatedPerSecond.toFixed(1)} repeated, the camera may be paused)`;
  }
  if (stats.width !== undefined && stats.height !== undefined) {
    parts.push(`${stats.width}x${stats.height}`);
  }
  if (detection === undefined) {
    parts.push("no person score yet");
    return `${name}: ${parts.join(", ")}`;
  }
  parts.push(`person score ${detection.score.toFixed(2)} (needs ${bars.person.toFixed(2)})`);
  const things = (detection.objects ?? []).flatMap(({ name, scores }) => {
    const count = scores.filter((score) => score >= bars.objects).length;
    return count === 0 ? [] : [`${objectWords(name, count)} (${(scores[0] ?? 0).toFixed(2)})`];
  });
  if (things.length > 0) parts.push(`also sees ${things.join(", ")}`);
  return `${name}: ${parts.join(", ")}`;
}
