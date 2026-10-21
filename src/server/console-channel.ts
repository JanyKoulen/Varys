import type { WebSocket } from "ws";
import {
  type ConsoleClientMessage,
  type ConsoleServerMessage,
  consoleClientMessage,
} from "../console/protocol.js";
import type { SensorHub } from "../sensors/hub.js";
import type { ActivityLog } from "./activity.js";
import type { DeviceStore } from "./devices.js";
import type { SocketChannel } from "./https-server.js";
import type { PairingTokens } from "./pairing.js";
import type { ConnectedSensors } from "./sensor-channel.js";
import { createInvalidMessageLimiter, parseJsonMessage, sendJson } from "./socket.js";
import type { UsageLog } from "./usage.js";

export interface ConsoleChannelOptions {
  sensorUrls: () => string[];
  devices: DeviceStore;
  pairing: PairingTokens;
  sensors: ConnectedSensors;
  hub: SensorHub;
  activity: ActivityLog;
  usage: Pick<UsageLog, "days" | "onChange">;
  log: (line: string) => void;
}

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

  const handle = async (
    message: ConsoleClientMessage,
    send: (message: ConsoleServerMessage) => void,
  ) => {
    switch (message.type) {
      case "refresh":
        send({ type: "status", sensorUrls: options.sensorUrls() });
        send(deviceList());
        send(activity());
        send(usage());
        break;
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
      socket.once("close", () => consoles.delete(socket));

      socket.on("message", (data, isBinary) => {
        const message = parseJsonMessage(consoleClientMessage, data, isBinary);
        if (message === undefined) {
          invalid();
          return;
        }
        handle(message, send).catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          options.log(`console request failed: ${reason}`);
          send({ type: "error", message: `Something went wrong: ${reason}` });
        });
      });
      send({ type: "status", sensorUrls: options.sensorUrls() });
      send(deviceList());
      send(activity());
      send(usage());
    },
  };
}
