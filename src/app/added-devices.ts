import { stat } from "node:fs/promises";
import { errorMessage } from "../core/unknown.js";
import { type AddedDevices, deviceKinds, listAddedDevices } from "../sensors/device-kinds.js";
import { ADDED_DEVICES_CHECK_MS, parseAppConfig, readConfigFile } from "../setup/config.js";

// The devices config.json adds, such as cameras and programs, follow the file while Varys runs:
// one added with `varys devices add`, by an agent or by hand is used within seconds, and one
// taken out is let go, without a restart.

export interface FollowOptions {
  path: string;
  /** The devices Varys started with. */
  current: AddedDevices;
  /** Uses the devices the file adds now. */
  apply(added: AddedDevices): void;
  log(line: string): void;
  /** Hears what is wrong with the file each time it changes, undefined once it is right. */
  problem?(mistake: string | undefined): void;
  everyMs?: number;
}

/** What changed, in a few words: "added Porch camera, took out Kitchen mic". */
function changes(before: AddedDevices, after: AddedDevices): string {
  const names = (added: AddedDevices) =>
    new Map(listAddedDevices(added).map((device) => [device.id, device.name]));
  const old = names(before);
  const now = names(after);
  const added = [...now].filter(([id]) => !old.has(id)).map(([, name]) => name);
  const gone = [...old].filter(([id]) => !now.has(id)).map(([, name]) => name);
  const kept = [...now].filter(([id]) => old.has(id)).length;
  return [
    ...(added.length > 0 ? [`added ${added.join(", ")}`] : []),
    ...(gone.length > 0 ? [`took out ${gone.join(", ")}`] : []),
    ...(added.length === 0 && gone.length === 0 && kept > 0 ? ["changed a device's settings"] : []),
  ].join(", ");
}

/** The devices as text to compare, a kind the file leaves out the same as one it lists empty. */
function text(added: AddedDevices): string {
  return JSON.stringify(deviceKinds.map((kind) => added[kind.key] ?? []));
}

/** Follows the devices config.json adds until stopped; resolves nothing, never throws. */
export function followAddedDevices(options: FollowOptions): () => void {
  let current = text(options.current);
  let devices = options.current;
  let seen: string | undefined;
  let checking = false;
  /** The last problem said, so a file left broken is said to be once. */
  let said: string | undefined;

  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const file = await stat(options.path).catch(() => undefined);
      const stamp = file === undefined ? "none" : `${file.mtimeMs}:${file.size}`;
      if (stamp === seen) return;
      seen = stamp;
      // The first look too: the file may have changed while Varys started, after it read it.
      let next: AddedDevices;
      try {
        next = parseAppConfig(await readConfigFile(options.path)).addedDevices;
      } catch (error) {
        const problem = errorMessage(error);
        options.problem?.(problem);
        if (problem !== said) {
          options.log(
            `config.json has a mistake, so its devices stay as they were until it's fixed: ${problem.split("\n").slice(0, 3).join(" ")}`,
          );
        }
        said = problem;
        return;
      }
      said = undefined;
      options.problem?.(undefined);
      const now = text(next);
      if (now === current) return;
      options.log(`config.json ${changes(devices, next)}`);
      current = now;
      devices = next;
      options.apply(next);
    } catch (error) {
      options.log(`couldn't read config.json's devices: ${errorMessage(error)}`);
    } finally {
      checking = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), options.everyMs ?? ADDED_DEVICES_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
