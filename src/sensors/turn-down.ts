import { errorMessage } from "../core/unknown.js";

// Turning a device's other sound down while the user may be talking to Varys, the same way on
// every kind of device: each one only says how loud it is, sets its volume, and whether it is
// playing anything besides Varys. Music goes down to a quarter of its volume and back up to
// what it was, unless someone changed the volume meanwhile; then theirs stays.

/** What plays goes down to this share of its volume. */
const SHARE = 0.25;
/** It goes back up by itself after this long, whatever happens, so it is never left quiet. */
const MAX_MS = 120_000;

/** A device's volume, from 0 to 1. */
export interface DeviceVolume {
  /** How loud the device plays now, if it can tell. */
  read(): Promise<number | undefined>;
  write(level: number): Promise<void>;
  /** It plays something now besides Varys, such as music. */
  playing(): Promise<boolean>;
}

/** Turns what the device plays down, or back up; calls queue, one after another. */
export interface TurnDown {
  (on: boolean): Promise<void>;
  /** It is turned down now. */
  readonly down: boolean;
}

export function createTurnDown(
  volume: DeviceVolume,
  options: { log?: (line: string) => void; maxMs?: number } = {},
): TurnDown {
  /** The volume the device had, and the one Varys turned it down to. */
  let turned: { from: number; to: number } | undefined;
  let backUp: ReturnType<typeof setTimeout> | undefined;
  let work = Promise.resolve();

  const turnDown = ((on: boolean): Promise<void> => {
    work = work
      .then(async () => {
        if (on) {
          if (turned !== undefined || !(await volume.playing())) return;
          const level = await volume.read();
          if (level === undefined || level <= 0) return;
          const to = Math.round(level * SHARE * 100) / 100;
          await volume.write(to);
          turned = { from: level, to };
          backUp = setTimeout(() => void turnDown(false), options.maxMs ?? MAX_MS);
          backUp.unref?.();
          return;
        }
        clearTimeout(backUp);
        const was = turned;
        turned = undefined;
        if (was === undefined) return;
        const level = await volume.read();
        if (level !== undefined && Math.abs(level - was.to) < 0.02) await volume.write(was.from);
      })
      .catch((error: unknown) => {
        options.log?.(`couldn't change the volume: ${errorMessage(error)}`);
      });
    return work;
  }) as TurnDown;
  Object.defineProperty(turnDown, "down", { get: () => turned !== undefined });
  return turnDown;
}
