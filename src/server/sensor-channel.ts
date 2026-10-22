import type { RawData, WebSocket } from "ws";
import { MAX_FRAME_BYTES, sensorBinaryMessage } from "../sensors/binary.js";
import type { AttachedSensor, SensorHub } from "../sensors/hub.js";
import {
  CLOSE_REJECTED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  COMPUTER_DEVICE_ID,
  type SensorClientMessage,
  type SensorServerMessage,
  sensorClientMessage,
  sensorUpdateMessage,
} from "../sensors/protocol.js";
import { isLocalRequest } from "./access.js";
import type { DeviceInfo, DeviceStore } from "./devices.js";
import type { SocketChannel } from "./https-server.js";
import type { PairingTokens } from "./pairing.js";
import { createInvalidMessageLimiter, parseJsonMessage, sendJson, toBuffer } from "./socket.js";

const COMPUTER_NAME = "This computer";

export interface ConnectedSensors {
  isConnected(deviceId: string): boolean;
  /** Tells a connected device it was removed and closes its socket. */
  revoke(deviceId: string): void;
  onChange(listener: () => void): () => void;
}

export interface SensorChannelOptions {
  devices: DeviceStore;
  pairing: PairingTokens;
  hub: SensorHub;
  log: (line: string) => void;
  authTimeoutMs?: number;
}

export function createSensorChannel(
  options: SensorChannelOptions,
): SocketChannel & ConnectedSensors {
  const sockets = new Map<string, WebSocket>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const touch = (deviceId: string) => {
    if (deviceId === COMPUTER_DEVICE_ID) return;
    options.devices.touch(deviceId).catch((error: unknown) => {
      options.log(`could not save device state: ${error instanceof Error ? error.message : error}`);
    });
  };

  const register = (socket: WebSocket, device: DeviceInfo): AttachedSensor => {
    const previous = sockets.get(device.id);
    sockets.set(device.id, socket);
    previous?.close(CLOSE_REPLACED, "Replaced by a newer connection");
    const sensor = options.hub.attach(device.id, {
      sendJson: (message) => sendJson(socket, message),
      sendBinary: (bytes) => {
        if (socket.readyState === socket.OPEN) socket.send(bytes);
      },
      bufferedAmount: () => socket.bufferedAmount,
    });
    socket.once("close", () => {
      sensor.detach();
      if (sockets.get(device.id) !== socket) return;
      sockets.delete(device.id);
      touch(device.id);
      changed();
    });
    touch(device.id);
    changed();
    return sensor;
  };

  const route = (
    sensor: AttachedSensor,
    device: DeviceInfo,
    data: RawData,
    isBinary: boolean,
  ): boolean => {
    if (isBinary) {
      const parsed = sensorBinaryMessage.safeParse(toBuffer(data));
      if (!parsed.success) return false;
      if (parsed.data.kind === "frame") sensor.frame(parsed.data.jpeg);
      else sensor.audio(parsed.data.samples);
      return true;
    }
    const message = parseJsonMessage(sensorUpdateMessage, data, isBinary);
    if (message === undefined) return false;
    if (message.type === "status") {
      sensor.status({ camera: message.camera, microphone: message.microphone });
    } else {
      if (message.gaps !== undefined && message.gaps > 0) {
        options.log(
          `${device.name} ran out of Varys's speech ${message.gaps} time${message.gaps === 1 ? "" : "s"} while playing it; the audio arrived too slowly`,
        );
      }
      sensor.played(message.streamId);
    }
    return true;
  };

  const authenticate = async (
    socket: WebSocket,
    send: (message: SensorServerMessage) => void,
    message: SensorClientMessage,
    local: boolean,
  ): Promise<DeviceInfo | undefined> => {
    if (message.type === "hello-local") {
      if (!local) {
        send({ type: "rejected", reason: "not-local" });
        socket.close(CLOSE_REJECTED, "Only the console on this computer can say hello-local");
        return undefined;
      }
      send({ type: "welcome", deviceId: COMPUTER_DEVICE_ID, name: COMPUTER_NAME });
      return { id: COMPUTER_DEVICE_ID, name: COMPUTER_NAME, pairedAt: "" };
    }
    if (message.type === "pair") {
      if (!options.pairing.consume(message.pairingToken)) {
        send({ type: "rejected", reason: "invalid-pairing-code" });
        socket.close(CLOSE_REJECTED, "Invalid pairing code");
        return undefined;
      }
      const { device, token } = await options.devices.add(message.name);
      options.log(`paired a new device: ${device.name}`);
      send({ type: "paired", deviceId: device.id, name: device.name, deviceToken: token });
      return device;
    }
    const device = options.devices.authenticate(message.deviceToken);
    if (device === undefined) {
      send({ type: "rejected", reason: "unknown-device" });
      socket.close(CLOSE_REJECTED, "Unknown device");
      return undefined;
    }
    send({ type: "welcome", deviceId: device.id, name: device.name });
    return device;
  };

  return {
    localOnly: false,
    maxPayload: MAX_FRAME_BYTES + 1024,
    accept(socket, request) {
      const send = (message: SensorServerMessage) => sendJson(socket, message);
      const local = isLocalRequest({
        remoteAddress: request.socket.remoteAddress,
        host: request.headers.host,
      });
      const invalid = createInvalidMessageLimiter(socket);
      let state: "waiting" | "authenticating" | "ready" = "waiting";

      const timer = setTimeout(() => {
        if (state === "waiting") socket.close(CLOSE_REJECTED, "Authentication timed out");
      }, options.authTimeoutMs ?? 10_000);
      socket.once("close", () => clearTimeout(timer));

      let sensor: { attached: AttachedSensor; device: DeviceInfo } | undefined;

      socket.on("message", (data, isBinary) => {
        if (sensor !== undefined) {
          if (!route(sensor.attached, sensor.device, data, isBinary)) invalid();
          return;
        }
        if (state !== "waiting") {
          invalid();
          return;
        }
        const message = parseJsonMessage(sensorClientMessage, data, isBinary);
        if (message === undefined) {
          socket.close(CLOSE_REJECTED, "Expected pair or hello");
          return;
        }
        state = "authenticating";
        authenticate(socket, send, message, local).then(
          (device) => {
            clearTimeout(timer);
            if (device === undefined || socket.readyState !== socket.OPEN) return;
            state = "ready";
            sensor = { attached: register(socket, device), device };
          },
          (error: unknown) => {
            options.log(`pairing failed: ${error instanceof Error ? error.message : error}`);
            socket.close(1011, "Internal error");
          },
        );
      });
    },
    isConnected: (deviceId) => sockets.has(deviceId),
    revoke(deviceId) {
      const socket = sockets.get(deviceId);
      if (socket === undefined) return;
      sendJson(socket, { type: "revoked" } satisfies SensorServerMessage);
      socket.close(CLOSE_REVOKED, "Device removed");
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
