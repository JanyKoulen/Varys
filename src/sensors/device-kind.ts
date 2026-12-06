import type { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AttachedSensor } from "./hub.js";
import type { SensorServerMessage } from "./protocol.js";

// The one contract between Varys and a kind of device it reaches by itself: one the user adds to
// config.json, such as a camera on the network, rather than one that connects to Varys, as a
// phone does. Everything Varys knows about a kind sits behind it, in that kind's own file, listed
// once in device-kinds.ts; the rest of Varys only sees devices with a camera, a microphone or a
// speaker. See docs/devices.md.

/** One device's entry in its kind's list in config.json. Every entry names its device. */
export interface DeviceEntry {
  /** How Varys names it, like a paired device: "Front door". */
  name: string;
  /** What else its kind needs to reach it, e.g. its address. */
  [setting: string]: unknown;
}

/**
 * A device's name in its entry: short enough to say and to show in a list, and without
 * control characters, which would reach the log and the terminal as they are.
 */
export const deviceName = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((name) => !/\p{Cc}/u.test(name), { message: "can't hold control characters" });

/**
 * A device's id from its kind's prefix and its name: "Front door" is "camera-front-door", and
 * "Küche" is "camera-kuche". A name with no letters or digits to spell it with, such as "車庫",
 * gets a short hash of itself.
 */
export function deviceIdFrom(prefix: string, name: string): string {
  const slug = name
    .normalize("NFKD")
    // The accents NFKD split off their letters, so "ü" is spelled "u", not "u-".
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${prefix}-${slug === "" ? createHash("sha256").update(name).digest("hex").slice(0, 8) : slug}`;
}

/**
 * What a kind does with one of its devices: say what it has as that comes and goes, hand on its
 * pictures, photos, events and what its microphone hears, and play what Varys says. `listen`
 * hears what Varys asks of the device, such as a photo.
 */
export type DeviceLink = Pick<
  AttachedSensor,
  "status" | "frame" | "call" | "player" | "photo" | "photoFailed" | "event" | "inUse"
> & {
  listen(handler: (message: SensorServerMessage) => void): void;
};

/** What a kind reaches its devices with. Tests swap the network and programs for fakes. */
export interface DeviceTools {
  /** A line for Varys's log, which starts with the device's name: "Front door: camera on". */
  log(line: string): void;
  fetch?: typeof fetch;
  spawn?: typeof spawn;
  /** The first wait before trying a device again, doubling each time. */
  retryMs?: number;
  /** A device that sends nothing for this long is started over. */
  stallMs?: number;
  /** Where Varys keeps the small programs it builds for this computer, e.g. ~/.varys/bin. */
  binDir?: string;
  /** The system Varys runs on; tests pretend another. */
  platform?: NodeJS.Platform;
  /** Where adapters are looked for, the user's own first. */
  adapterFolders?: readonly string[];
  /** How long a program gets to say hello; tests make it short. */
  helloMs?: number;
}

export interface DeviceKind<Entry extends DeviceEntry = DeviceEntry> {
  /** Its list in config.json, e.g. "cameras". */
  readonly key: string;
  /** What one of its devices is called, e.g. "camera", in what Varys says about a wrong entry. */
  readonly noun: string;
  /** How one is added from the command line, e.g. `varys devices add camera "Front door" --url …`. */
  readonly example: string;
  /** What an entry in its list holds. A wrong entry is said to be wrong from it, by its path. */
  readonly entry: z.ZodType<Entry>;
  /**
   * The device's id, from its entry, e.g. "camera-front-door". It stays the same from one start
   * to the next, as places keep picks by it, and starts like no other kind's ids do.
   */
  deviceId(entry: Entry): string;
  /**
   * Reaches the device until closed. It says through `link` what the device has as that comes
   * and goes, starting from nothing at all, and keeps trying while the device can't be reached,
   * saying so once in the log rather than at every try.
   */
  start(entry: Entry, link: DeviceLink, tools: DeviceTools): { close(): void };
}
