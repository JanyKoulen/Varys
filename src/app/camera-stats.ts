import type { FrameStats } from "../sensors/hub.js";

/** One verbose line per camera, e.g. "Kitchen phone: 3.0 frames/s, 360x640, person score 0.07 (needs 0.50)". */
export function describeCamera(
  name: string,
  stats: FrameStats,
  score: number | undefined,
  threshold: number,
): string {
  const parts = [`${stats.framesPerSecond.toFixed(1)} frames/s`];
  if (stats.repeatedPerSecond > 0) {
    parts[0] += ` (${stats.repeatedPerSecond.toFixed(1)} repeated, the camera may be paused)`;
  }
  if (stats.width !== undefined && stats.height !== undefined) {
    parts.push(`${stats.width}x${stats.height}`);
  }
  parts.push(
    score === undefined
      ? "no person score yet"
      : `person score ${score.toFixed(2)} (needs ${threshold.toFixed(2)})`,
  );
  return `${name}: ${parts.join(", ")}`;
}
