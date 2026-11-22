import type { DeviceEntry, DeviceKind, DeviceTools } from "./device-kind.js";
import type { SensorHub } from "./hub.js";
import { networkCameraKind } from "./network-camera.js";
import { programDeviceKind } from "./program-device.js";

/** The kinds of device the user can add to config.json, each under its own key. */
export const deviceKinds: readonly DeviceKind[] = [networkCameraKind, programDeviceKind];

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
  readonly list: readonly AddedDevice[];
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
  const running = kinds.flatMap((kind) =>
    (added[kind.key] ?? []).map((entry) => {
      const sensor = hub.attach(kind.deviceId(entry), { sendJson: () => {} }, nothing);
      const reached = kind.start(entry, sensor, tools);
      return {
        close() {
          reached.close();
          sensor.detach();
        },
      };
    }),
  );
  return {
    list: listAddedDevices(added, kinds),
    close() {
      for (const device of running) device.close();
    },
  };
}
