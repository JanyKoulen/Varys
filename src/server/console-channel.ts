import type { WebSocket } from "ws";
import {
  type ConsoleClientMessage,
  type ConsoleServerMessage,
  consoleClientMessage,
  type EyeState,
  type LiveState,
} from "../console/protocol.js";
import type { SensorHub } from "../sensors/hub.js";
import type { ActivityLog } from "./activity.js";
import type { DeviceStore } from "./devices.js";
import type { SocketChannel } from "./https-server.js";
import type { PairingTokens } from "./pairing.js";
import type { Places } from "./places.js";
import type { ConnectedSensors } from "./sensor-channel.js";
import { createInvalidMessageLimiter, parseJsonMessage, sendJson } from "./socket.js";
import type { UsageLog } from "./usage.js";

export interface ConsoleChannelOptions {
  sensorUrls: () => string[];
  devices: DeviceStore;
  pairing: PairingTokens;
  sensors: ConnectedSensors;
  hub: SensorHub;
  places: Places;
  activity: ActivityLog;
  usage: Pick<UsageLog, "days" | "onChange">;
  /** What the live panel draws; undefined until Varys has started. */
  live?: () => LiveState | undefined;
  /** The picture of what Varys sees; undefined when no camera is on. */
  eye?: () => Promise<EyeState | undefined>;
  log: (line: string) => void;
}

/** How often the live panel is checked for a change, while a console is open. */
const liveEveryMs = 100;
/** How often the picture of what Varys sees is sent, while a console shows it. */
const eyeEveryMs = 1000;

export function createConsoleChannel(options: ConsoleChannelOptions): SocketChannel {
  const consoles = new Set<WebSocket>();

  const deviceList = (): ConsoleServerMessage => ({
    type: "devices",
    devices: options.devices.list().map((device) => {
      const status = options.hub.status(device.id);
      return {
        ...device,
        connected: options.sensors.isConnected(device.id),
        camera: status?.camera ?? false,
        microphone: status?.microphone ?? false,
      };
    }),
  });
  const broadcastDevices = () => {
    const message = deviceList();
    for (const socket of consoles) sendJson(socket, message);
  };
  options.sensors.onChange(broadcastDevices);
  options.hub.onChange(broadcastDevices);

  const placeList = (): ConsoleServerMessage => ({
    type: "places",
    places: options.places.list().map((place) => ({
      id: place.id,
      name: place.name,
      chosen: place.chosen,
      using: place.using,
      options: place.options,
    })),
  });
  const broadcastPlaces = () => {
    const message = placeList();
    for (const socket of consoles) sendJson(socket, message);
  };
  // A device that turns its microphone on can take a role, even if no role moved.
  options.hub.onChange(broadcastPlaces);
  options.sensors.onChange(broadcastPlaces);
  options.places.onChange(broadcastPlaces);

  const activity = (): ConsoleServerMessage => ({
    type: "activity",
    entries: options.activity.entries(),
  });
  options.activity.onChange(() => {
    const message = activity();
    for (const socket of consoles) sendJson(socket, message);
  });

  const usage = (): ConsoleServerMessage => ({ type: "usage", days: options.usage.days() });
  options.usage.onChange(() => {
    const message = usage();
    for (const socket of consoles) sendJson(socket, message);
  });

  // The live panel: sent only while a console is open, and only when it changed.
  let lastLive = "";
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  const sendLive = (force: boolean) => {
    const live = options.live?.();
    if (live === undefined) return;
    const message: ConsoleServerMessage = { type: "live", live };
    const text = JSON.stringify(message);
    if (!force && text === lastLive) return;
    lastLive = text;
    for (const socket of consoles) sendJson(socket, message);
  };
  const followLive = () => {
    if (consoles.size > 0 && liveTimer === undefined && options.live !== undefined) {
      liveTimer = setInterval(() => sendLive(false), liveEveryMs);
      liveTimer.unref?.();
    } else if (consoles.size === 0 && liveTimer !== undefined) {
      clearInterval(liveTimer);
      liveTimer = undefined;
    }
  };

  // The picture of what Varys sees: taken only while a console asked to see it.
  const watchers = new Set<WebSocket>();
  let eyeTimer: ReturnType<typeof setInterval> | undefined;
  let looking = false;
  const sendEye = async () => {
    if (looking || options.eye === undefined) return;
    looking = true;
    try {
      const eye = await options.eye().catch(() => undefined);
      const message: ConsoleServerMessage =
        eye === undefined ? { type: "eye" } : { type: "eye", eye };
      for (const socket of watchers) sendJson(socket, message);
    } finally {
      looking = false;
    }
  };
  const followEye = () => {
    if (watchers.size > 0 && eyeTimer === undefined) {
      void sendEye();
      eyeTimer = setInterval(() => void sendEye(), eyeEveryMs);
      eyeTimer.unref?.();
    } else if (watchers.size === 0 && eyeTimer !== undefined) {
      clearInterval(eyeTimer);
      eyeTimer = undefined;
    }
  };

  const handle = async (
    message: ConsoleClientMessage,
    send: (message: ConsoleServerMessage) => void,
    socket: WebSocket,
  ) => {
    switch (message.type) {
      case "eye":
        if (message.on) watchers.add(socket);
        else watchers.delete(socket);
        followEye();
        break;
      case "refresh":
        send({ type: "status", sensorUrls: options.sensorUrls() });
        send(deviceList());
        send(placeList());
        send(activity());
        send(usage());
        sendLive(true);
        break;
      case "use": {
        const choice = await options.places.choose(message.role, message.deviceId, message.place);
        const device = choice.device === undefined ? "automatic" : choice.device.name;
        options.log(`${message.role} for ${choice.place} set to ${device} in the console`);
        broadcastPlaces();
        break;
      }
      case "create-pairing": {
        const { token, expiresAt } = options.pairing.create();
        const links = options.sensorUrls().map((url) => `${url}#pair=${token}`);
        send({ type: "pairing", links, expiresAt });
        break;
      }
      case "revoke":
        options.sensors.revoke(message.deviceId);
        if (await options.devices.revoke(message.deviceId)) {
          options.log("removed a paired device");
          broadcastDevices();
        }
        break;
    }
  };

  return {
    localOnly: true,
    maxPayload: 64 * 1024,
    accept(socket) {
      const send = (message: ConsoleServerMessage) => sendJson(socket, message);
      const invalid = createInvalidMessageLimiter(socket);
      consoles.add(socket);
      followLive();
      socket.once("close", () => {
        consoles.delete(socket);
        watchers.delete(socket);
        followLive();
        followEye();
      });

      socket.on("message", (data, isBinary) => {
        const message = parseJsonMessage(consoleClientMessage, data, isBinary);
        if (message === undefined) {
          invalid();
          return;
        }
        handle(message, send, socket).catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          options.log(`console request failed: ${reason}`);
          send({ type: "error", message: `Something went wrong: ${reason}` });
        });
      });
      send({ type: "status", sensorUrls: options.sensorUrls() });
      send(deviceList());
      send(placeList());
      send(activity());
      send(usage());
      // The panel is otherwise sent only when it changes, which a quiet room may not do.
      const live = options.live?.();
      if (live !== undefined) send({ type: "live", live });
    },
  };
}
