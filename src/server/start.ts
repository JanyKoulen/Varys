import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EyeState, LiveState } from "../console/protocol.js";
import { defined } from "../core/defined.js";
import { varysHome } from "../core/paths.js";
import type { AudioSink, AudioSource, FrameSource } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import type { AudioPeer, LocalAudioDevice, LocalAudioRoute } from "../sensors/call-audio.js";
import { type CastDevice, findCastDevices } from "../sensors/cast-discovery.js";
import {
  type CastSpeakerSettings,
  castSpeakerDeviceId,
  startCastSpeakers,
} from "../sensors/cast-speaker.js";
import { COMPUTER_AUDIO_DEVICE_ID, COMPUTER_AUDIO_NAME } from "../sensors/computer-audio.js";
import type { DeviceTools } from "../sensors/device-kind.js";
import {
  type AddedDevice,
  type AddedDevices,
  listAddedDevices,
  startAddedDevices,
} from "../sensors/device-kinds.js";
import {
  createSensorHub,
  type FrameStats,
  type SensorStatus,
  type SpeakingSignal,
} from "../sensors/hub.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME } from "../sensors/mac-audio.js";
import { COMPUTER_DEVICE_ID, namedApart } from "../sensors/protocol.js";
import { type ActivityLog, createActivityLog } from "./activity.js";
import { credentialsCover, loadOrCreateCertificate } from "./certificate.js";
import { createConsoleChannel } from "./console-channel.js";
import { CONSOLE_KEY_PARAM, loadOrCreateConsoleKey } from "./console-key.js";
import { type DeviceInfo, openDeviceStore } from "./devices.js";
import { createHttpsServer } from "./https-server.js";
import { lanNetwork } from "./network.js";
import { createPairingTokens, pairingLink } from "./pairing.js";
import { createPlaces, type PlaceSettings, type Places, type Role } from "./places.js";
import { createSensorChannel } from "./sensor-channel.js";
import { localDate, openUsageLog, type UsageLog } from "./usage.js";
import { type CallAnswerer, createWebRtcCalls } from "./webrtc.js";

export const DEFAULT_PORT = 8443;

export interface StartOptions {
  /** Runtime data folder; defaults to `VARYS_HOME` or `~/.varys`. */
  home?: string;
  port?: number;
  /** Interface to listen on; defaults to all interfaces so phones can connect. */
  host?: string | undefined;
  /** Built pages; defaults to `dist/pages` next to the compiled server. */
  pagesDir?: string;
  /** LAN addresses to put in the certificate and pairing links; detected when omitted. */
  addresses?: string[];
  /** Places from config.json; one place with every device when omitted. */
  places?: Record<string, PlaceSettings>;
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
  /** How often sockets are pinged, and dropped when they stop answering; for tests. */
  heartbeatMs?: number;
  /** How often the computer's addresses and the certificate are looked at again; for tests. */
  addressCheckMs?: number;
  /**
   * This computer's name on the local network, e.g. "anns-mac.local", which the certificate
   * covers too: it stays the same when the address changes.
   */
  localName?: string;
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
  castSpeakers(): { id: string; name: string }[];
  /** Whether a device is sending camera and microphone; undefined while it isn't connected. */
  sensorStatus(deviceId: string): SensorStatus | undefined;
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

const COMPUTER_NAME = "This computer";

/** This computer's own audio devices, the Mac's first: places prefer them for hearing and speaking. */
const localAudioIds = [MAC_AUDIO_DEVICE_ID, COMPUTER_AUDIO_DEVICE_ID] as const;
type LocalAudioId = (typeof localAudioIds)[number];
const localAudioNames = new Map<string, string>([
  [MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME],
  [COMPUTER_AUDIO_DEVICE_ID, COMPUTER_AUDIO_NAME],
]);

/** The device id of one of this computer's own microphones or speakers, e.g. its AirPods. */
export function ownAudioDeviceId(carrier: string, uid: string): string {
  return `${carrier}-${createHash("sha256").update(uid).digest("hex").slice(0, 10)}`;
}

function defaultPagesDir(): string {
  return fileURLToPath(new URL("../pages/", import.meta.url));
}

function formatHost(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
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
  const certificateFor = (list: readonly string[]) => ({
    hostnames: ["localhost", ...(options.localName === undefined ? [] : [options.localName])],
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
  /** Told when the addresses change, so an open console shows the new one. */
  const addressListeners = new Set<() => void>();

  const devices = await openDeviceStore(join(home, "devices.json")).catch(giveUp);
  const pairing = createPairingTokens();
  /** The devices config.json adds, as they are now. */
  let addedList: readonly AddedDevice[] = listAddedDevices(options.addedDevices ?? {});
  /** This computer's own microphones and speakers that are ready, by device id. */
  const localAudio = new Map<LocalAudioId, AudioPeer>();
  /**
   * Each microphone and speaker the computer's own audio can switch to (its EarPods, a
   * Bluetooth speaker), a device of its own whose audio that one carries.
   */
  const ownDevices = () =>
    [...localAudio.entries()].flatMap(([carrier, peer]) => {
      const all = peer.routes?.devices() ?? [];
      // Two of a kind with one name, such as two USB headsets, get a name each; a microphone
      // and a speaker may share one, as a role tells them apart.
      const kind = (device: LocalAudioDevice) => `${device.input} ${device.output}`;
      const apart = new Map<LocalAudioDevice, string>();
      for (const each of new Set(all.map(kind))) {
        const same = all.filter((device) => kind(device) === each);
        const named = namedApart(same.map((device) => ({ name: device.name, id: device.uid })));
        same.forEach((device, index) => {
          apart.set(device, named[index]?.name ?? device.name);
        });
      }
      return all.map((device) => ({
        id: ownAudioDeviceId(carrier, device.uid),
        name: apart.get(device) ?? device.name,
        carrier,
        device,
      }));
    });
  const ownDevice = (deviceId: string) => ownDevices().find((own) => own.id === deviceId);
  const nameOf = (deviceId: string) =>
    localAudioNames.get(deviceId) ??
    ownDevice(deviceId)?.name ??
    devices.list().find((device) => device.id === deviceId)?.name ??
    addedList.find((device) => device.id === deviceId)?.name ??
    castSpeakerList().find((speaker) => speaker.id === deviceId)?.name ??
    COMPUTER_NAME;
  const hub = createSensorHub({ log: (deviceId, line) => log(`${nameOf(deviceId)} ${line}`) });
  const sensors = createSensorChannel({
    devices,
    pairing,
    hub,
    calls: options.calls ?? createWebRtcCalls(),
    ownHosts: () => [
      "localhost",
      ...(options.localName === undefined ? [] : [options.localName.toLowerCase()]),
      ...addresses,
    ],
    log,
  });
  let stopped = false;
  /** Cast speakers another app plays on now, such as music from a phone, by device id. */
  const busySpeakers = new Set<string>();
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
    find: options.findCastDevices ?? (() => findCastDevices()),
    everyFound: options.findSpeakers ?? true,
    log,
  });
  /** The Cast speakers in config.json, found or not, then the others found on the network. */
  const castSpeakerList = () => {
    const listed = (options.castSpeakers ?? []).map(({ name }) => ({
      id: castSpeakerDeviceId(name),
      name,
    }));
    const found = castSpeakers
      .list()
      .filter((speaker) => !speaker.listed)
      .map(({ id, name }) => ({ id, name }));
    return [...listed, ...found];
  };
  const places = createPlaces({
    places: options.places ?? {},
    // The console on this computer streams as its own device, which is never in the paired list.
    devices: () => [
      ...localAudioIds.filter((id) => localAudio.has(id)).map((id) => ({ id, name: nameOf(id) })),
      ...ownDevices().map(({ id, name }) => ({ id, name })),
      { id: COMPUTER_DEVICE_ID, name: COMPUTER_NAME },
      ...devices.list().map(({ id, name }) => ({ id, name })),
      ...addedList.map(({ id, name }) => ({ id, name })),
      ...castSpeakerList(),
    ],
    // Casting a line stops what plays there, so Varys speaks elsewhere while it can.
    busy: (deviceId) => busySpeakers.has(deviceId),
    // A speaker only found on the network, not in config.json, speaks only once it is picked,
    // and so does one of the computer's own, which otherwise follows the computer's default.
    pickedOnly: (deviceId) =>
      ownDevice(deviceId) !== undefined ||
      castSpeakers.list().some((speaker) => speaker.id === deviceId && !speaker.listed),
    via: (deviceId) => ownDevice(deviceId)?.carrier,
    // The Mac's or the computer's own audio hears and speaks unless another device is picked.
    preferred: (role) =>
      role === "camera" ? undefined : localAudioIds.find((id) => localAudio.has(id)),
    status: (deviceId) => {
      const own = ownDevice(deviceId);
      if (own === undefined) return hub.status(deviceId);
      if (hub.status(own.carrier) === undefined) return undefined;
      return { camera: false, microphone: own.device.input, speaker: own.device.output };
    },
    calling: (deviceId) => hub.calling(ownDevice(deviceId)?.carrier ?? deviceId),
    // A speaker Varys casts to has no echo canceller that a microphone near it knows of.
    roomSpeaker: (deviceId) => hub.playsLines(deviceId),
    frames: hub.frameSource,
    speakers: hub.audioSink,
    microphones: hub.audioSource,
    speaking: hub.speaking,
    frameStats: (deviceId) => hub.frameStats(deviceId),
    ...(options.savePlace === undefined ? {} : { save: options.savePlace }),
    log,
  });
  // Before anyone else hears of a change, so they see the roles as they now are.
  hub.onChange(() => places.refresh());
  // The computer's own audio uses the microphone and speaker its places picked, by the first
  // place that picked one; the computer's default ones otherwise.
  places.onChange(() => {
    for (const [carrier, peer] of localAudio) {
      if (peer.routes === undefined) continue;
      const route: LocalAudioRoute = {};
      for (const place of places.ids()) {
        for (const role of ["microphone", "speaker"] as const) {
          const using = places.device(place, role);
          const own = using === undefined ? undefined : ownDevice(using.id);
          if (own?.carrier === carrier) route[role] ??= own.device.uid;
        }
      }
      peer.routes.use(route);
    }
  });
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
      const stopDevices = peer.routes?.onDevices(() => places.refresh());
      const sensor = hub.attach(id, { sendJson: () => {} });
      peer.onClose(() => {
        stopDevices?.();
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
    ...defined({ localName: options.localName }),
    pagesDir: options.pagesDir ?? defaultPagesDir(),
    log,
    consoleKey,
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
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
    places.close();
    for (const peer of [...localAudio.values()]) peer.close();
    throw error;
  }
  port = (server.address() as AddressInfo).port;

  // Varys runs for days: the laptop joins another network, Wi-Fi comes up after Varys started,
  // or the certificate nears its end. Pairing links then name the address the computer has now,
  // and phones get a certificate that covers it, without a restart. A Docker or VPN network that
  // comes up beside the Wi-Fi keeps the certificate: phones there accepted that one.
  let following = false;
  const followNetwork = async () => {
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

  // Each added device is a device from the start, with what it has on as it comes and goes.
  const added = startAddedDevices(options.addedDevices ?? {}, hub, {
    binDir: join(home, "bin"),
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
      places.refresh();
    },
    castSpeakers: castSpeakerList,
    sensorStatus: (deviceId) => hub.status(deviceId),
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
      clearInterval(networkCheck);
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
      // Closing sensor sockets records "last seen"; let those writes land before returning.
      await new Promise((resolve) => setImmediate(resolve));
      await devices.flush();
      await usage.flush();
    },
  };
}
