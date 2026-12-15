import { afterAll, beforeAll } from "vitest";

/**
 * Runs the enclosing `describe`'s tests in `zone`; Node reads TZ again whenever it is set. The
 * zone the process had is then set back by name, as Windows stays in the last zone set when TZ
 * is deleted, which would move every later test in a shared worker to it.
 */
export function useTimeZone(zone: string): void {
  const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  beforeAll(() => {
    process.env.TZ = zone;
  });
  afterAll(() => {
    process.env.TZ = before;
  });
}
