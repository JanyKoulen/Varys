import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONSOLE_KEY_PARAM, type EyeState, type LiveState } from "../console/protocol.js";
import { varysHome } from "../core/paths.js";
import type { AudioSink, AudioSource, FrameSource } from "../core/providers.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import { watchForWake } from "../core/wake.js";
import { adapterFolders } from "../sensors/adapters.js";
import type { AudioPeer } from "../sensors/call-audio.js";
import { type CastDevice, findCastDevices } from "../sensors/cast-discovery.js";
import {
  type CastSpeakerNews,
  type CastSpeakerSettings,
  castSpeakerDeviceId,
  startCastSpeakers,
} from "../sensors/cast-speakers.js";
import { COMPUTER_AUDIO_DEVICE_ID, COMPUTER_AUDIO_NAME } from "../sensors/computer-audio.js";
import { type DeviceEntry, type DeviceTools, deviceIdFrom } from "../sensors/device-kind.js";
import {
  type AddedDevice,
  type AddedDevices,
  listAddedDevices,
  startAddedDevices,
} from "../sensors/device-kinds.js";
import { type DlnaDevice, findDlnaDevices } from "../sensors/dlna-discovery.js";
import { startDlnaSpeakers } from "../sensors/dlna-speakers.js";
import {
  createSensorHub,
  type FrameStats,
  type SensorStatus,
  type SpeakingSignal,
} from "../sensors/hub.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME } from "../sensors/mac-audio.js";
import { cameraDeviceId } from "../sensors/network-camera.js";
import { type FoundCamera, findOnvifCameras } from "../sensors/onvif-discovery.js";
import { COMPUTER_DEVICE_ID, COMPUTER_DEVICE_NAME } from "../sensors/protocol.js";
import { type FoundSatellite, findWyomingSatellites } from "../sensors/wyoming-discovery.js";
import { type ActivityLog, createActivityLog } from "./activity.js";
import { type AddedCamera, type CameraNews, cameraNews } from "./camera-addresses.js";
import { credentialsCover, loadOrCreateCertificate } from "./certificate.js";
import { createConsoleChannel } from "./console-channel.js";
import { loadOrCreateConsoleKey } from "./console-key.js";
import { type DeviceInfo, openDeviceStore } from "./devices.js";
import { createHttpsServer } from "./https-server.js";
import { lanNetwork } from "./network.js";
import { createPairingTokens, pairingLink } from "./pairing.js";
import {
  createPlaces,
  type PlaceSettings,
  type Places,
  type PoolDevice,
  type Role,
} from "./places.js";
import { type AddedSatellite, type SatelliteNews, satelliteNews } from "./satellite-addresses.js";
import { createSensorChannel } from "./sensor-channel.js";
import { localDate, openUsageLog, type UsageLog } from "./usage.js";
import { type CallAnswerer, createWebRtcCalls } from "./webrtc.js";

// Starts the server phones and the console connect to, and everything that hangs off it: the HTTPS
// server and its certificate, the paired devices, the sensor and console WebSockets, audio calls,
// this computer's own audio, Cast speakers, the devices config.json adds, and the places that
// decide which device hears, sees and speaks where. `startServer` wires them together and returns
// what the rest of Varys uses.

export const DEFAULT_PORT = 8443;

export interface StartOptions {
  /** Runtime data folder; defaults to `VARYS_HOME` or `~/.varys`. */
  home?: string;
  port?: number;
  /** Interface to listen on; defaults to all interfaces so phones can connect. */
  host?: string;
  /** Built pages; defaults to `dist/pages` next to the compiled server. */
  pagesDir?: string;
  /** LAN addresses to put in the certificate and pairing links; detected when omitted. */
  addresses?: string[];
  /** Places from config.json; one place with every device when omitted. */
  places?: Record<string, PlaceSettings>;
  /** Whether a place may move to another microphone now: not while a conversation is on there. */
  steady?: (place: string) => boolean;
  /** Keeps a device picked in the console for the next start. */
  savePlace?: (place: string, role: Role, ref: string | undefined) => Promise<void>;
  log?: (line: string) => void;
  /** Sets up devices' audio calls; WebRTC unless a test swaps it. */
  calls?: CallAnswerer;
  /**
   * The Mac's own microphone and speaker, once ready. They become a device of their own that
   * places use for hearing and speaking unless another is picked.
   */
  macAudio?: Promise<AudioPeer | undefined>;
  /**
   * The computer's own microphone and speaker on Linux and Windows, once ready. Like the Mac's,
   * they become a device that places use for hearing and speaking unless another is picked.
   */
  computerAudio?: Promise<AudioPeer | undefined>;
  /** The devices config.json adds, such as cameras by address, by their kind's key. */
  addedDevices?: AddedDevices;
  /** Cast speakers such as a Google Home, each a device of its own with only a speaker. */
  castSpeakers?: CastSpeakerSettings[];
  /**
   * Whether every Cast speaker on the network is offered to pick, not only those in
   * `castSpeakers`; one only found is used only when picked.
   */
  findSpeakers?: boolean;
  /** How Cast speakers are found on the network; for tests. */
  findCastDevices?: () => Promise<CastDevice[]>;
  /** How DLNA speakers and TVs are found on the network; for tests. */
  findDlnaDevices?: () => Promise<DlnaDevice[]>;
  /** Whether cameras on the network are looked for, so Varys can offer them. */
  findCameras?: boolean;
  /** How cameras are found on the network; for tests. */
  findOnvifCameras?: () => Promise<FoundCamera[]>;
  /**
   * Keeps what Varys learned about cameras config.json adds: each one's ONVIF id, and the new
   * address of one that moved, e.g. in config.json.
   */
  keepCameras?: (news: CameraNews[]) => Promise<void>;
  /** How voice satellites are found on the network; for tests. */
  findWyomingSatellites?: () => Promise<FoundSatellite[]>;
  /**
   * Keeps what Varys learned about satellites config.json adds: the name each announces, and
   * the new address of one that moved, e.g. in config.json.
   */
  keepSatellites?: (news: SatelliteNews[]) => Promise<void>;
  /** Tells when the computer wakes from sleep; a timer that notices the time it slept unless given. */
  watchForWake?: (onWake: (sleptMs: number) => void) => () => void;
  /** How often Varys checks whether to look for cameras again; for tests. */
  cameraCheckMs?: number;
  /** Keeps what Varys learned about a Cast speaker, its Cast id and new name, e.g. in config.json. */
  keepCastSpeaker?: (news: CastSpeakerNews) => Promise<void>;
  /** How often sockets are pinged, and dropped when they stop answering; for tests. */
  heartbeatMs?: number;
  /** How often the computer's addresses and the certificate are looked at again; for tests. */
  addressCheckMs?: number;
  /**
   * This computer's name on the local network, e.g. "anns-mac.local", which the certificate
   * covers too: it stays the same when the address changes.
   */
  localName?: string;
  /**
   * Looks the computer's name up again, e.g. after the user renamed it in System Settings, so
   * the certificate and the phones follow; the name never changes while Varys runs unless given.
   */
  findLocalName?: () => Promise<string | undefined>;
  /** This computer trusts Varys's certificate, so its console can be HTTPS too. */
  secureConsole?: boolean;
  /** How added devices are reached; for tests. */
  deviceTools?: Omit<DeviceTools, "log">;
}

export interface RunningServer {
  port: number;
  /** The console's link, with the key that lets a browser on this computer in. */
  consoleUrl: string;
  sensorUrls: string[];
  /** Which device is each place's microphone, camera and speaker. */
  places: Places;
  /** Latest camera frame per place or device. */
  frames: FrameSource;
  /** Plays audio on a place's or a device's speaker. */
  speakers: AudioSink;
  /** Microphone audio per place or device, PCM16 mono 16 kHz. */
  microphones: AudioSource;
  /** Whether Varys's speech is playing in a place or on a device right now. */
  speaking: SpeakingSignal;
  /** Frame rate, repeats and size per camera over the last few seconds; for diagnostics. */
  frameStats(deviceId: string): FrameStats | undefined;
  /** The devices config.json adds, such as cameras by address. */
  addedDevices(): readonly AddedDevice[];
  /** Follows a change to the devices config.json adds, without a restart. */
  setAddedDevices(added: AddedDevices): void;
  /** The Cast speakers in config.json, found or not, then the others found on the network. */
  castSpeakers(): PoolDevice[];
  /** The speakers and TVs found on the network that play over DLNA and aren't Cast devices. */
  dlnaSpeakers(): PoolDevice[];
  /** Cameras found on the network that config.json doesn't add yet. */
  nearby(): NearbyDevice[];
  /** Whether a device is sending camera and microphone; undefined while it isn't connected. */
  sensorStatus(deviceId: string): SensorStatus | undefined;
  /** Called with each event a device sends, such as a doorbell saying it was pressed. */
  onDeviceEvent(listener: (event: SentEvent) => void): () => void;
  /** The connected devices that said which events they may send, with those events. */
  eventSenders(): EventSender[];
  /** One-time links a phone opens to pair, one per address, as the console's QR code has. */
  pairingLinks(): { links: string[]; expiresAt: number; code: string };
  /** Tokens Varys's own runs used today. */
  tokensToday(): number;
  /** Paired devices, and a way to hear about pairing, removal and reconnects. */
  devices: {
    list(): DeviceInfo[];
    onChange(listener: () => void): () => void;
  };
  /** Lines shown in the console's timeline. */
  activity: Pick<ActivityLog, "add" | "entries" | "marks">;
  /** Tokens per agent per day, shown in the console. */
  usage: Pick<UsageLog, "record">;
  /** Gives the console's live panel what to draw, once Varys knows it. */
  setLive(source: () => LiveState | undefined): void;
  /** Gives the console the picture of what Varys sees, once Varys knows it. */
  setEye(source: () => Promise<EyeState | undefined>): void;
  close(): Promise<void>;
}

/** This computer's own audio devices, the Mac's first: places prefer them for hearing and speaking. */
const localAudioIds = [MAC_AUDIO_DEVICE_ID, COMPUTER_AUDIO_DEVICE_ID] as const;
type LocalAudioId = (typeof localAudioIds)[number];
const localAudioNames = new Map<string, string>([
  [MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME],
  [COMPUTER_AUDIO_DEVICE_ID, COMPUTER_AUDIO_NAME],
]);

function defaultPagesDir(): string {
  return fileURLToPath(new URL("../pages/", import.meta.url));
}

function formatHost(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

/** An event a device sent, with who sent it and where. */
export interface SentEvent {
  /** The device's id. */
  device: string;
  deviceName: string;
  /** The place the device is in, if any. */
  place?: string;
  name: string;
  /** A few words about it from the device. Untrusted. */
  data?: string;
}

/** A connected device that said which events it may send. */
export interface EventSender {
  id: string;
  name: string;
  place?: string;
  events: readonly string[];
}

/** A device found on the network that Varys can't use until the user adds it. */
export interface NearbyDevice {
  /** E.g. "onvif-1a2b3c4d…", from its own id, so it stays when its address changes. */
  id: string;
  kind: "camera";
  name: string;
  model?: string;
  address: string;
}

/** How long after a wake Varys looks again, once the Wi-Fi is back. */
const AFTER_WAKE_MS = 15_000;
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

export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
  const home = options.home ?? varysHome();
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const currentNetwork = () =>
    options.addresses
      ? { addresses: options.addresses, certified: options.addresses }
      : lanNetwork();
  const network = currentNetwork();
  let addresses = network.addresses;
  /** This computer's name on the local network, as it is now. */
  let currentName = options.localName;
  const certificateFor = (list: readonly string[]) => ({
    hostnames: ["localhost", ...(currentName === undefined ? [] : [currentName])],
    addresses: ["127.0.0.1", "::1", ...list],
  });

  // This computer's audio, ready now or later, is closed when Varys can't start: its recorder
  // would keep the microphone on and the process from exiting.
  const giveUp = (error: unknown): never => {
    for (const ready of [options.macAudio, options.computerAudio]) {
      void ready?.then(
        (peer) => peer?.close(),
        () => {},
      );
    }
    throw error;
  };

  let credentials = await loadOrCreateCertificate(
    join(home, "certs"),
    certificateFor(network.certified),
    network.addresses,
  ).catch(giveUp);
  if (credentials.generated) log("created a new certificate");
  const consoleKey = await loadOrCreateConsoleKey(join(home, "console-key")).catch(giveUp);

  let port = options.port ?? DEFAULT_PORT;
  const sensorUrls = () =>
    addresses.map((address) => `https://${formatHost(address)}:${port}/sensor/`);
  /** Every way a phone can reach this computer now: by its name, then by each address. */
  const origins = () =>
    [...(currentName === undefined ? [] : [currentName]), ...addresses].map(
      (host) => `https://${formatHost(host)}:${port}`,
    );
  /** Told when the addresses change, so an open console shows the new one. */
  const addressListeners = new Set<() => void>();

  const devices = await openDeviceStore(join(home, "devices.json")).catch(giveUp);
  const pairing = createPairingTokens();
  /** The devices config.json adds, as they are now. */
  let addedList: readonly AddedDevice[] = listAddedDevices(options.addedDevices ?? {});
  let addedEntries: AddedDevices = options.addedDevices ?? {};
  // Cameras on the network are looked for now and then, to offer those not added yet, and to
  // follow one config.json adds to its new address.
  let foundCameras: FoundCamera[] = [];
  let camerasSearchedAt = Number.NEGATIVE_INFINITY;
  /** The cameras config.json adds by an address. */
  const addedCameras = (): AddedCamera[] =>
    (addedEntries.cameras ?? []).flatMap((entry) =>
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
  const cameraWorks = (name: string) => hub.status(cameraDeviceId(name))?.camera === true;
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
  // Satellites config.json adds are looked for on the network too, to follow one that moved.
  let satellitesSearchedAt = Number.NEGATIVE_INFINITY;
  const addedSatellites = (): AddedSatellite[] =>
    (addedEntries.satellites ?? []).flatMap((entry) =>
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
    hub.status(deviceIdFrom("satellite", name))?.microphone === true;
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
    const again = options.cameraCheckMs ?? CAMERA_LOST_SEARCH_MS;
    if (since >= CAMERA_SEARCH_MS || (lost && since >= again)) void lookForSatellites();
  }, options.cameraCheckMs ?? CAMERA_LOST_SEARCH_MS);
  satelliteSearch.unref();
  const cameraSearch =
    options.findCameras === false
      ? undefined
      : setInterval(() => {
          const since = Date.now() - camerasSearchedAt;
          const lost = addedCameras().some(
            (camera) => camera.id !== undefined && !cameraWorks(camera.name),
          );
          const again = options.cameraCheckMs ?? CAMERA_LOST_SEARCH_MS;
          if (since >= CAMERA_SEARCH_MS || (lost && since >= again)) {
            void lookForCameras();
          }
        }, options.cameraCheckMs ?? CAMERA_LOST_SEARCH_MS);
  cameraSearch?.unref();
  /** This computer's own microphones and speakers that are ready, by device id. */
  const localAudio = new Map<LocalAudioId, AudioPeer>();
  const nameOf = (deviceId: string) =>
    localAudioNames.get(deviceId) ??
    devices.list().find((device) => device.id === deviceId)?.name ??
    addedList.find((device) => device.id === deviceId)?.name ??
    castSpeakerList().find((speaker) => speaker.id === deviceId)?.name ??
    dlnaSpeakerList().find((speaker) => speaker.id === deviceId)?.name ??
    COMPUTER_DEVICE_NAME;
  const hub = createSensorHub({ log: (deviceId, line) => log(`${nameOf(deviceId)} ${line}`) });
  // The first look, once the hub can say which cameras and satellites work.
  if (cameraSearch !== undefined) void lookForCameras();
  void lookForSatellites();
  const sensors = createSensorChannel({
    devices,
    pairing,
    hub,
    calls: options.calls ?? createWebRtcCalls(),
    ownHosts: () => [
      "localhost",
      ...(currentName === undefined ? [] : [currentName.toLowerCase()]),
      ...addresses,
    ],
    origins,
    log,
  });
  let stopped = false;
  /** Cast speakers another app plays on now, such as music from a phone, by device id. */
  const busySpeakers = new Set<string>();
  /** Where the Cast devices found last are: a DLNA renderer there is left to Cast. */
  let castAddresses = new Set<string>();
  let castSearched = () => {};
  /** The first search for Cast devices is done, or has taken too long to wait for. */
  const firstCastSearch = new Promise<void>((resolve) => {
    castSearched = resolve;
    setTimeout(resolve, 15_000).unref();
  });
  // Each Cast speaker is a device once it is found, with only a speaker.
  const castSpeakers = startCastSpeakers(options.castSpeakers ?? [], {
    attach: (id, player) => {
      if (stopped) return { detach() {} };
      const sensor = hub.attach(id, { sendJson: () => {} }, { camera: false, microphone: false });
      sensor.player(player);
      return {
        detach() {
          busySpeakers.delete(id);
          sensor.detach();
        },
        busy(on) {
          if (on) busySpeakers.add(id);
          else busySpeakers.delete(id);
          places.refresh();
        },
      };
    },
    find: async () => {
      try {
        const found = await (options.findCastDevices ?? (() => findCastDevices()))();
        castAddresses = new Set(found.map((device) => device.address));
        return found;
      } finally {
        castSearched();
      }
    },
    everyFound: options.findSpeakers ?? true,
    // Places keep a speaker by its device id from now on, so a rename doesn't lose it.
    learned: (news) => {
      const before = news.before;
      places.keepById(news.deviceId, [
        before.name,
        before.deviceId,
        castSpeakerDeviceId({ name: before.name }),
        news.name,
      ]);
      options.keepCastSpeaker?.(news).catch((error: unknown) => {
        log(`couldn't keep ${news.name} in config.json: ${errorMessage(error)}`);
      });
    },
    log,
  });
  // Each speaker or TV that plays over DLNA, and isn't a Cast device too, is a device once found.
  const dlnaSpeakers =
    options.findSpeakers === false
      ? undefined
      : startDlnaSpeakers({
          attach: (id, player) => {
            if (stopped) return { detach() {} };
            const sensor = hub.attach(
              id,
              { sendJson: () => {} },
              { camera: false, microphone: false },
            );
            sensor.player(player);
            return { detach: () => sensor.detach() };
          },
          // After the Cast devices are known, so a TV that is both stays a Cast device.
          find: async () => {
            await firstCastSearch;
            return (options.findDlnaDevices ?? (() => findDlnaDevices()))();
          },
          skip: (device) => castAddresses.has(device.address),
          log,
        });
  const dlnaSpeakerList = (): PoolDevice[] =>
    (dlnaSpeakers?.list() ?? []).map(({ id, name, model }) => ({
      id,
      name,
      namedByDevice: true,
      found: true,
      model,
    }));
  /** The Cast speakers in config.json, found or not, then the others found on the network. */
  const castSpeakerList = () =>
    [...castSpeakers.listed(), ...castSpeakers.list().filter((speaker) => !speaker.listed)].map(
      ({ id, name, namedByDevice, listed, model }): PoolDevice => ({
        id,
        name,
        ...(namedByDevice ? { namedByDevice } : {}),
        // Not in config.json: Varys found it by itself, and offers it.
        ...(listed ? {} : { found: true }),
        model,
      }),
    );
  const places = createPlaces({
    places: options.places ?? {},
    // The console on this computer streams as its own device, which is never in the paired list.
    // The computer is one speaker and one microphone: the ones its sound settings use, so
    // headphones, AirPods or a Bluetooth speaker are the computer's to pick, not Varys's.
    devices: () => [
      ...localAudioIds.filter((id) => localAudio.has(id)).map((id) => ({ id, name: nameOf(id) })),
      { id: COMPUTER_DEVICE_ID, name: COMPUTER_DEVICE_NAME },
      ...devices.list().map(({ id, name }) => ({ id, name })),
      ...addedList.map(({ id, name }) => ({ id, name })),
      ...castSpeakerList(),
      ...dlnaSpeakerList(),
    ],
    // Casting a line stops what plays there, so Varys speaks elsewhere while it can.
    busy: (deviceId) => busySpeakers.has(deviceId),
    // A speaker only found on the network, not in config.json, speaks only once it is picked.
    pickedOnly: (deviceId) =>
      castSpeakers.list().some((speaker) => speaker.id === deviceId && !speaker.listed) ||
      dlnaSpeakerList().some((speaker) => speaker.id === deviceId),
    // The Mac's or the computer's own audio hears and speaks unless another device is picked.
    preferred: (role) =>
      role === "camera" ? undefined : localAudioIds.find((id) => localAudio.has(id)),
    status: (deviceId) => hub.status(deviceId),
    calling: (deviceId) => hub.calling(deviceId),
    // A speaker Varys casts to has no echo canceller that a microphone near it knows of.
    roomSpeaker: (deviceId) => hub.playsLines(deviceId),
    frames: hub.frameSource,
    speakers: hub.audioSink,
    microphones: hub.audioSource,
    speaking: hub.speaking,
    frameStats: (deviceId) => hub.frameStats(deviceId),
    save: options.savePlace,
    log,
    steady: options.steady,
  });
  // Before anyone else hears of a change, so they see the roles as they now are.
  hub.onChange(() => places.refresh());
  // A phone the user touches is where they are: it speaks for the place.
  hub.onInUse((deviceId) => places.userAt(deviceId));
  /** Makes this computer's own audio a device once it is ready: it hears, and it speaks. */
  const attachLocalAudio = (
    id: LocalAudioId,
    ready: Promise<AudioPeer | undefined> | undefined,
  ) => {
    void ready?.then((peer) => {
      if (peer === undefined) return;
      // Ready only after Varys stopped, e.g. the Mac helper took its half-minute to build.
      if (stopped) {
        peer.close();
        return;
      }
      localAudio.set(id, peer);
      const sensor = hub.attach(id, { sendJson: () => {} });
      peer.onClose(() => {
        localAudio.delete(id);
        sensor.detach();
      });
      sensor.status({ camera: false, microphone: true });
      sensor.call(peer);
    });
  };
  sensors.onChange(() => places.refresh());
  const activity = createActivityLog();
  const usage = await openUsageLog(join(home, "usage.json"), { log }).catch(giveUp);
  let live: (() => LiveState | undefined) | undefined;
  let eye: (() => Promise<EyeState | undefined>) | undefined;

  const { server, closeSockets, closeAllConnections, setCredentials } = createHttpsServer({
    credentials,
    localName: () => currentName,
    // The phone page may check the other ways to reach this computer, on any port.
    pageOrigins: () =>
      [...(currentName === undefined ? [] : [currentName]), ...addresses].map(
        (host) => `https://${formatHost(host)}:*`,
      ),
    pagesDir: options.pagesDir ?? defaultPagesDir(),
    log,
    consoleKey,
    heartbeatMs: options.heartbeatMs,
    channels: {
      "/ws/console": createConsoleChannel({
        sensorUrls,
        onSensorUrlsChange: (listener) => addressListeners.add(listener),
        devices,
        pairing,
        sensors,
        hub,
        places,
        activity,
        usage,
        live: () => live?.(),
        eye: async () => eye?.(),
        log,
      }),
      "/ws/sensor": sensors,
    },
  });

  attachLocalAudio(MAC_AUDIO_DEVICE_ID, options.macAudio);
  attachLocalAudio(COMPUTER_AUDIO_DEVICE_ID, options.computerAudio);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, options.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    // E.g. the port is taken. This computer's audio, ready now or later, is closed: its recorder
    // would keep the microphone on and the process from exiting.
    stopped = true;
    closeSockets();
    castSpeakers.close();
    dlnaSpeakers?.close();
    places.close();
    for (const peer of [...localAudio.values()]) peer.close();
    throw portProblem(error, port) ?? error;
  }
  port = (server.address() as AddressInfo).port;

  // Varys runs for days: the laptop joins another network, Wi-Fi comes up after Varys started,
  // or the certificate nears its end. Pairing links then name the address the computer has now,
  // and phones get a certificate that covers it, without a restart. A Docker or VPN network that
  // comes up beside the Wi-Fi keeps the certificate: phones there accepted that one.
  let following = false;
  const followNetwork = async () => {
    // The computer renamed in its settings: its new name, which the certificate must cover.
    const name =
      options.findLocalName === undefined
        ? currentName
        : await options.findLocalName().catch(() => currentName);
    if (name !== currentName && name !== undefined) {
      log(`this computer is called ${name} on the network now`);
      currentName = name;
    }
    const next = currentNetwork();
    const moved = next.addresses.join() !== addresses.join();
    const covered = credentialsCover(credentials, certificateFor(next.certified));
    if (following || (!moved && covered)) return;
    following = true;
    try {
      addresses = next.addresses;
      if (moved) {
        log(`network address is now ${next.addresses.join(" or ") || "none"}`);
        for (const listener of addressListeners) listener();
      }
      const renewed = await loadOrCreateCertificate(
        join(home, "certs"),
        certificateFor(next.certified),
        next.addresses,
      );
      if (renewed.cert !== credentials.cert || renewed.outside !== credentials.outside) {
        credentials = renewed;
        setCredentials(renewed);
      }
      if (renewed.generated) log("renewed the certificate");
    } catch (error) {
      log(`could not renew the certificate: ${errorMessage(error)}`);
    } finally {
      following = false;
    }
  };
  const networkCheck = setInterval(() => void followNetwork(), options.addressCheckMs ?? 30_000);
  networkCheck.unref();
  // A laptop that slept may wake on another network, and its speakers' connections are gone:
  // Varys looks again at once, and once more when the Wi-Fi has had time to come back.
  const lookAgain = () => {
    if (stopped) return;
    void followNetwork();
    castSpeakers.search();
    dlnaSpeakers?.search();
    if (cameraSearch !== undefined) void lookForCameras();
    void lookForSatellites();
  };
  let afterWake: NodeJS.Timeout | undefined;
  const stopWatchingWake = (options.watchForWake ?? watchForWake)((sleptMs) => {
    log(
      `the computer woke up after ${Math.round(sleptMs / 60_000)} minutes; looking for the network and devices again`,
    );
    lookAgain();
    clearTimeout(afterWake);
    afterWake = setTimeout(lookAgain, AFTER_WAKE_MS);
    afterWake.unref();
  });

  // Each added device is a device from the start, with what it has on as it comes and goes.
  const added = startAddedDevices(options.addedDevices ?? {}, hub, {
    binDir: join(home, "bin"),
    adapterFolders: adapterFolders(home),
    ...options.deviceTools,
    log,
  });

  return {
    port,
    // Plain HTTP on this computer: browsers allow the camera and microphone there without a
    // certificate. Once the computer trusts Varys's certificate, HTTPS, with no warning at all.
    // The key lets the browser in; it opens the console on this computer only.
    consoleUrl: `${options.secureConsole === true ? "https" : "http"}://localhost:${port}/console/?${CONSOLE_KEY_PARAM}=${consoleKey}`,
    sensorUrls: sensorUrls(),
    places,
    frames: places.frames,
    speakers: places.speakers,
    microphones: places.microphones,
    speaking: places.speaking,
    frameStats: (id) => places.frameStats(id),
    addedDevices: () => added.list(),
    setAddedDevices(next) {
      if (stopped) return;
      added.update(next);
      addedList = added.list();
      addedEntries = next;
      places.refresh();
    },
    castSpeakers: castSpeakerList,
    dlnaSpeakers: dlnaSpeakerList,
    nearby: () => notAdded(foundCameras, addedEntries),
    sensorStatus: (deviceId) => hub.status(deviceId),
    onDeviceEvent: (listener) =>
      hub.onEvent((deviceId, event) => {
        const place = places.placeOf(deviceId);
        listener({
          device: deviceId,
          deviceName: nameOf(deviceId),
          ...(place === undefined ? {} : { place }),
          ...event,
        });
      }),
    eventSenders: () =>
      [...devices.list(), ...addedList].flatMap(({ id, name }) => {
        const events = hub.status(id)?.events ?? [];
        if (events.length === 0) return [];
        const place = places.placeOf(id);
        return [{ id, name, ...(place === undefined ? {} : { place }), events }];
      }),
    pairingLinks() {
      const { token, expiresAt } = pairing.create();
      return {
        links: sensorUrls().map((url) => pairingLink(url, token)),
        expiresAt,
        code: token,
      };
    },
    tokensToday() {
      const today = usage.days().find((day) => day.date === localDate(new Date()));
      return (today?.agents ?? []).reduce(
        (sum, agent) => sum + agent.inputTokens + agent.outputTokens,
        0,
      );
    },
    devices: {
      list: () => devices.list(),
      onChange(listener) {
        const stopSensors = sensors.onChange(listener);
        const stopHub = hub.onChange(listener);
        const stopPlaces = places.onChange(listener);
        return () => {
          stopSensors();
          stopHub();
          stopPlaces();
        };
      },
    },
    activity: {
      add: (text, detail, at) => activity.add(text, detail, at),
      entries: () => activity.entries(),
      marks: () => activity.marks(),
    },
    usage: { record: (agent, tokens, at) => usage.record(agent, tokens, at) },
    setLive(source) {
      live = source;
    },
    setEye(source) {
      eye = source;
    },
    async close() {
      stopped = true;
      clearInterval(cameraSearch);
      clearInterval(networkCheck);
      clearInterval(satelliteSearch);
      stopWatchingWake();
      clearTimeout(afterWake);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        closeSockets();
        closeAllConnections();
      });
      places.close();
      // Their recorders and players would keep running, and an echo canceller stay loaded.
      for (const peer of [...localAudio.values()]) peer.close();
      added.close();
      castSpeakers.close();
      dlnaSpeakers?.close();
      // Closing sensor sockets records "last seen"; let those writes land before returning.
      await new Promise((resolve) => setImmediate(resolve));
      await devices.flush();
      await usage.flush();
    },
  };
}

/**
 * Why Varys couldn't open its port, and what to do, for the two reasons a person can fix; else
 * undefined. Node's own words ("listen EADDRINUSE: address already in use 0.0.0.0:8443") say
 * neither who has the port nor what to do next.
 */
export function portProblem(
  error: unknown,
  port: number,
  platform: NodeJS.Platform = process.platform,
): Error | undefined {
  const code = errorCode(error);
  if (code === "EADDRINUSE") {
    const who =
      platform === "win32" ? `\`netstat -ano | findstr :${port}\`` : `\`lsof -i :${port}\``;
    return new Error(
      `Another program already uses port ${port}, which Varys needs for phones and the console. ${who} shows which one: close it and start Varys again, or start on another port with \`varys start --port ${port === 8444 ? 8445 : 8444}\`.`,
      { cause: error },
    );
  }
  if (code === "EACCES" && port < 1024) {
    return new Error(
      `This computer doesn't let Varys open port ${port}: ports below 1024 need administrator rights. Pick a higher one, such as \`varys start --port 8443\`.`,
      { cause: error },
    );
  }
  return undefined;
}
