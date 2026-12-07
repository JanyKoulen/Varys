import { errorMessage } from "../core/unknown.js";
import { type DeviceEntry, deviceIdFrom } from "../sensors/device-kind.js";
import type { AddedDevices } from "../sensors/device-kinds.js";
import type { SensorStatus } from "../sensors/hub.js";
import { cameraDeviceId } from "../sensors/network-camera.js";
import { type FoundCamera, findOnvifCameras } from "../sensors/onvif-discovery.js";
import { type FoundSatellite, findWyomingSatellites } from "../sensors/wyoming-discovery.js";
import { type AddedCamera, type CameraNews, cameraNews } from "./camera-addresses.js";
import { type AddedSatellite, type SatelliteNews, satelliteNews } from "./satellite-addresses.js";

// Cameras and voice satellites on the network, looked for now and then: the cameras config.json
// doesn't add yet are offered, and a camera or satellite it adds that the router moved to another
// address is followed there (see camera-addresses.ts and satellite-addresses.ts). Varys looks
// every five minutes, every minute while one it knows by its id isn't working, and whenever it
// is asked to, such as after the computer wakes.

/** A device found on the network that Varys can't use until the user adds it. */
export interface NearbyDevice {
  /** E.g. "onvif-1a2b3c4d…", from its own id, so it stays when its address changes. */
  id: string;
  kind: "camera";
  name: string;
  model?: string;
  address: string;
}

/** How often Varys looks for cameras on the network. */
const CAMERA_SEARCH_MS = 5 * 60_000;
/** How often it looks while a camera config.json adds by its ONVIF id isn't working. */
const CAMERA_LOST_SEARCH_MS = 60_000;

/** The host a camera entry in config.json reaches, from its address; undefined for a program. */
function hostOfEntry(entry: DeviceEntry): string | undefined {
  const url = typeof entry.url === "string" ? entry.url : undefined;
  if (url === undefined) return undefined;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** The cameras found that no camera in config.json reaches yet, to offer. */
export function notAdded(found: readonly FoundCamera[], added: AddedDevices): NearbyDevice[] {
  const hosts = new Set(
    Object.values(added).flatMap((entries) => (entries ?? []).map(hostOfEntry)),
  );
  // One config.json knows by its ONVIF id is added, wherever it is now.
  const ids = new Set(
    (added.cameras ?? []).flatMap((entry) => (typeof entry.id === "string" ? [entry.id] : [])),
  );
  return found
    .filter((camera) => !hosts.has(camera.address.toLowerCase()) && !ids.has(camera.id))
    .map((camera) => ({
      id: `onvif-${camera.id}`,
      kind: "camera" as const,
      name: camera.name,
      address: camera.address,
      model: camera.model,
    }));
}

export interface DeviceSearchOptions {
  /** The devices config.json adds, as they are now. */
  added: () => AddedDevices;
  /** What a device sends now; undefined while it isn't connected. */
  status: (deviceId: string) => SensorStatus | undefined;
  /** Whether cameras on the network are looked for, so Varys can offer them. */
  findCameras?: boolean;
  /** How cameras are found on the network; for tests. */
  findOnvifCameras?: () => Promise<FoundCamera[]>;
  /** Keeps what Varys learned about cameras config.json adds, e.g. in config.json. */
  keepCameras?: (news: CameraNews[]) => Promise<void>;
  /** How voice satellites are found on the network; for tests. */
  findWyomingSatellites?: () => Promise<FoundSatellite[]>;
  /** Keeps what Varys learned about satellites config.json adds, e.g. in config.json. */
  keepSatellites?: (news: SatelliteNews[]) => Promise<void>;
  /** How often Varys checks whether to look again; for tests. */
  checkMs?: number;
  log: (line: string) => void;
}

export interface DeviceSearch {
  /** Looks again now, e.g. after the computer woke on another network. */
  search(): void;
  /** Cameras found on the network that config.json doesn't add yet. */
  nearby(): NearbyDevice[];
  close(): void;
}

/** Looks for cameras and satellites now, and again now and then until closed. */
export function startDeviceSearch(options: DeviceSearchOptions): DeviceSearch {
  const { log } = options;
  let foundCameras: FoundCamera[] = [];
  let camerasSearchedAt = Number.NEGATIVE_INFINITY;
  /** The cameras config.json adds by an address. */
  const addedCameras = (): AddedCamera[] =>
    (options.added().cameras ?? []).flatMap((entry) =>
      typeof entry.name === "string" && typeof entry.url === "string"
        ? [
            {
              name: entry.name,
              url: entry.url,
              ...(typeof entry.id === "string" ? { id: entry.id } : {}),
            },
          ]
        : [],
    );
  const cameraWorks = (name: string) => options.status(cameraDeviceId(name))?.camera === true;
  const lookForCameras = async () => {
    camerasSearchedAt = Date.now();
    const find = options.findOnvifCameras ?? (() => findOnvifCameras());
    foundCameras = await find().catch(() => foundCameras);
    const news = cameraNews(foundCameras, addedCameras(), cameraWorks);
    if (news.length === 0 || options.keepCameras === undefined) return;
    for (const each of news) {
      if (each.moved !== undefined) {
        log(
          `${each.name} is at ${each.moved.to} now, not ${each.moved.from}; Varys follows it there`,
        );
      }
    }
    await options
      .keepCameras(news)
      .catch((error: unknown) =>
        log(`couldn't keep what Varys learned about the cameras: ${errorMessage(error)}`),
      );
  };
  let satellitesSearchedAt = Number.NEGATIVE_INFINITY;
  const addedSatellites = (): AddedSatellite[] =>
    (options.added().satellites ?? []).flatMap((entry) =>
      typeof entry.name === "string" && typeof entry.address === "string"
        ? [
            {
              name: entry.name,
              address: entry.address,
              ...(typeof entry.id === "string" ? { id: entry.id } : {}),
            },
          ]
        : [],
    );
  const satelliteWorks = (name: string) =>
    options.status(deviceIdFrom("satellite", name))?.microphone === true;
  const lookForSatellites = async () => {
    const satellites = addedSatellites();
    if (satellites.length === 0 || options.keepSatellites === undefined) return;
    satellitesSearchedAt = Date.now();
    const find = options.findWyomingSatellites ?? (() => findWyomingSatellites());
    const found = await find().catch((): FoundSatellite[] => []);
    const news = satelliteNews(found, satellites, satelliteWorks);
    if (news.length === 0) return;
    for (const each of news) {
      if (each.moved !== undefined) {
        log(
          `${each.name} is at ${each.moved.to} now, not ${each.moved.from}; Varys follows it there`,
        );
      }
    }
    await options
      .keepSatellites(news)
      .catch((error: unknown) =>
        log(`couldn't keep what Varys learned about the satellites: ${errorMessage(error)}`),
      );
  };
  const satelliteSearch = setInterval(() => {
    const since = Date.now() - satellitesSearchedAt;
    const lost = addedSatellites().some(
      (satellite) => satellite.id !== undefined && !satelliteWorks(satellite.name),
    );
    const again = options.checkMs ?? CAMERA_LOST_SEARCH_MS;
    if (since >= CAMERA_SEARCH_MS || (lost && since >= again)) void lookForSatellites();
  }, options.checkMs ?? CAMERA_LOST_SEARCH_MS);
  satelliteSearch.unref();
  const cameraSearch =
    options.findCameras === false
      ? undefined
      : setInterval(() => {
          const since = Date.now() - camerasSearchedAt;
          const lost = addedCameras().some(
            (camera) => camera.id !== undefined && !cameraWorks(camera.name),
          );
          const again = options.checkMs ?? CAMERA_LOST_SEARCH_MS;
          if (since >= CAMERA_SEARCH_MS || (lost && since >= again)) {
            void lookForCameras();
          }
        }, options.checkMs ?? CAMERA_LOST_SEARCH_MS);
  cameraSearch?.unref();
  const search = () => {
    if (cameraSearch !== undefined) void lookForCameras();
    void lookForSatellites();
  };
  search();

  return {
    search,
    nearby: () => notAdded(foundCameras, options.added()),
    close() {
      clearInterval(cameraSearch);
      clearInterval(satelliteSearch);
    },
  };
}
