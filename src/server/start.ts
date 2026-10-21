import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AudioSink, type AudioSource, type FrameSource, varysHome } from "../core/index.js";
import {
  createSensorHub,
  type FrameStats,
  type SensorStatus,
  type SpeakingSignal,
} from "../sensors/hub.js";
import { type ActivityLog, createActivityLog } from "./activity.js";
import { loadOrCreateCertificate } from "./certificate.js";
import { createConsoleChannel } from "./console-channel.js";
import { type DeviceInfo, openDeviceStore } from "./devices.js";
import { createHttpsServer } from "./https-server.js";
import { lanAddresses } from "./network.js";
import { createPairingTokens } from "./pairing.js";
import { createSensorChannel } from "./sensor-channel.js";
import { openUsageLog, type UsageLog } from "./usage.js";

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
  log?: (line: string) => void;
}

export interface RunningServer {
  port: number;
  consoleUrl: string;
  sensorUrls: string[];
  /** Latest camera frame per device. */
  frames: FrameSource;
  /** Plays audio on a device's speaker. */
  speakers: AudioSink;
  /** Microphone audio per device, PCM16 mono 16 kHz. */
  microphones: AudioSource;
  /** Whether Varys's speech is playing on a device right now. */
  speaking: SpeakingSignal;
  /** Frame rate, repeats and size per camera over the last few seconds; for diagnostics. */
  frameStats(deviceId: string): FrameStats | undefined;
  /** Whether a device is sending camera and microphone; undefined while it isn't connected. */
  sensorStatus(deviceId: string): SensorStatus | undefined;
  /** Paired devices, and a way to hear about pairing, removal and reconnects. */
  devices: {
    list(): DeviceInfo[];
    onChange(listener: () => void): () => void;
  };
  /** Lines shown in the console's timeline. */
  activity: Pick<ActivityLog, "add">;
  /** Tokens per agent per day, shown in the console. */
  usage: Pick<UsageLog, "record">;
  close(): Promise<void>;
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
  const addresses = options.addresses ?? lanAddresses();

  const credentials = await loadOrCreateCertificate(join(home, "certs"), {
    hostnames: ["localhost"],
    addresses: ["127.0.0.1", "::1", ...addresses],
  });
  if (credentials.generated) log("created a new self-signed certificate");

  let port = options.port ?? DEFAULT_PORT;
  const sensorUrls = () =>
    addresses.map((address) => `https://${formatHost(address)}:${port}/sensor/`);

  const devices = await openDeviceStore(join(home, "devices.json"));
  const pairing = createPairingTokens();
  const hub = createSensorHub();
  const sensors = createSensorChannel({ devices, pairing, hub, log });
  const activity = createActivityLog();
  const usage = await openUsageLog(join(home, "usage.json"), { log });

  const { server, closeSockets } = createHttpsServer({
    credentials,
    pagesDir: options.pagesDir ?? defaultPagesDir(),
    log,
    channels: {
      "/ws/console": createConsoleChannel({
        sensorUrls,
        devices,
        pairing,
        sensors,
        hub,
        activity,
        usage,
        log,
      }),
      "/ws/sensor": sensors,
    },
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;

  return {
    port,
    consoleUrl: `https://localhost:${port}/console/`,
    sensorUrls: sensorUrls(),
    frames: hub.frameSource,
    speakers: hub.audioSink,
    microphones: hub.audioSource,
    speaking: hub.speaking,
    frameStats: (deviceId) => hub.frameStats(deviceId),
    sensorStatus: (deviceId) => hub.status(deviceId),
    devices: {
      list: () => devices.list(),
      onChange(listener) {
        const stopSensors = sensors.onChange(listener);
        const stopHub = hub.onChange(listener);
        return () => {
          stopSensors();
          stopHub();
        };
      },
    },
    activity: { add: (text, detail, at) => activity.add(text, detail, at) },
    usage: { record: (agent, tokens, at) => usage.record(agent, tokens, at) },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        closeSockets();
        server.closeAllConnections();
      });
      // Closing sensor sockets records "last seen"; let those writes land before returning.
      await new Promise((resolve) => setImmediate(resolve));
      await devices.flush();
      await usage.flush();
    },
  };
}
