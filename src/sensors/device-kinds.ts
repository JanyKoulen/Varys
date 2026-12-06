import { adapterDeviceKind } from "./adapter-device.js";
import type { DeviceEntry, DeviceKind, DeviceLink, DeviceTools } from "./device-kind.js";
import type { SensorHub } from "./hub.js";
import { networkCameraKind } from "./network-camera.js";
import { programDeviceKind } from "./program-device.js";
import type { SensorServerMessage } from "./protocol.js";
import { webcamKind } from "./webcam.js";
import { satelliteKind } from "./wyoming-satellite.js";

/** The kinds of device the user can add to config.json, each under its own key. */
export const deviceKinds: readonly DeviceKind[] = [
  adapterDeviceKind,
  networkCameraKind,
  programDeviceKind,
  satelliteKind,
  webcamKind,
];

/**
 * The devices config.json adds, by their kind's key, e.g. `{ cameras: [...] }`, each entry as
 * its kind's schema read it.
 */
export type AddedDevices = Readonly<Record<string, readonly DeviceEntry[] | undefined>>;

/** One device config.json adds. */
export interface AddedDevice {
  id: string;
  name: string;
  /** Its kind's noun, e.g. "camera". */
  kind: string;
}

/** Every device config.json adds, kind by kind, in the order the file lists them. */
export function listAddedDevices(
  added: AddedDevices,
  kinds: readonly DeviceKind[] = deviceKinds,
): AddedDevice[] {
  return kinds.flatMap((kind) =>
    (added[kind.key] ?? []).map((entry) => ({
      id: kind.deviceId(entry),
      name: entry.name,
      kind: kind.noun,
    })),
  );
}

export interface RunningDevices {
  /** The devices config.json adds now. */
  list(): readonly AddedDevice[];
  /**
   * Follows a change to config.json: a device no longer listed is let go, a new one reached,
   * and one whose entry changed starts over with it. The others carry on as they are.
   */
  update(added: AddedDevices): void;
  close(): void;
}

/**
 * Makes each device config.json adds a device in the hub from the start, with nothing on until
 * its kind says what it has, and keeps it reached until closed.
 */
export function startAddedDevices(
  added: AddedDevices,
  hub: Pick<SensorHub, "attach">,
  tools: DeviceTools,
  kinds: readonly DeviceKind[] = deviceKinds,
): RunningDevices {
  const nothing = { camera: false, microphone: false, speaker: false };
  /** Each device reached, by id, with its entry as it was when it started. */
  const running = new Map<string, { entry: string; close(): void }>();
  let list: readonly AddedDevice[] = [];

  const update = (next: AddedDevices) => {
    const wanted = new Map(
      kinds.flatMap((kind) =>
        (next[kind.key] ?? []).map((entry) => [kind.deviceId(entry), { kind, entry }] as const),
      ),
    );
    for (const [id, device] of running) {
      const still = wanted.get(id);
      if (still !== undefined && JSON.stringify(still.entry) === device.entry) continue;
      device.close();
      running.delete(id);
    }
    for (const [id, { kind, entry }] of wanted) {
      if (running.has(id)) continue;
      let listener: ((message: SensorServerMessage) => void) | undefined;
      const sensor = hub.attach(id, { sendJson: (message) => listener?.(message) }, nothing);
      const link: DeviceLink = {
        ...sensor,
        listen(handler) {
          listener = handler;
        },
      };
      const reached = kind.start(entry, link, tools);
      running.set(id, {
        entry: JSON.stringify(entry),
        close() {
          reached.close();
          sensor.detach();
        },
      });
    }
    list = listAddedDevices(next, kinds);
  };
  update(added);

  return {
    list: () => list,
    update,
    close() {
      for (const device of running.values()) device.close();
      running.clear();
    },
  };
}
