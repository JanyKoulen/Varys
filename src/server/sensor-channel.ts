import type { WebSocket } from "ws";
import { errorMessage } from "../core/unknown.js";
import { MAX_PHOTO_BYTES } from "../sensors/binary.js";
import { createDeviceSession, type DeviceSession } from "../sensors/device-session.js";
import type { AttachedSensor, SensorHub } from "../sensors/hub.js";
import {
  CLOSE_REJECTED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  CLOSE_TIMED_OUT,
  COMPUTER_DEVICE_ID,
  COMPUTER_DEVICE_NAME,
  DEVICE_PROTOCOL,
  type SensorClientMessage,
  type SensorServerMessage,
  sensorClientMessage,
} from "../sensors/protocol.js";
import { hostnameOf, originOf } from "./access.js";
import type { DeviceInfo, DeviceStore } from "./devices.js";
import type { SocketChannel } from "./https-server.js";
import type { PairingTokens } from "./pairing.js";
import {
  createInvalidMessageLimiter,
  parseJsonMessage,
  readJson,
  sendJson,
  toBuffer,
} from "./socket.js";
import type { CallAnswerer } from "./webrtc.js";

// The WebSocket a paired device streams over. A new device pairs with a one-time code and gets a
// token of its own; after that it says hello with the token. Its frames, audio and photos go to the
// sensor hub, and every message is checked against sensors/protocol.ts. Sockets that haven't paired
// or said hello are limited in number and in what they may send, since anyone on the network can
// open one.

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
  /** Sets up each device's audio call. */
  calls: CallAnswerer;
  log: (line: string) => void;
  /**
   * The names and addresses this computer answers on now, lowercased: a phone that paired on
   * one of them still has its token there.
   */
  ownHosts?: () => readonly string[];
  /** The ways a phone can reach this computer now, told to it so it can switch when one stops. */
  origins?: () => readonly string[];
  authTimeoutMs?: number;
  /** Sockets waiting to pair or say hello at once; see {@link WAITING_PER_ADDRESS}. */
  waitingPerAddress?: number;
  waitingInAll?: number;
}

/**
 * What a socket may send before it paired or said hello. A pair message is a few hundred bytes,
 * while the socket takes a whole photo once a device is in: without this, anyone on the network
 * could open sockets that each make Varys hold megabytes it never asked for.
 */
const UNAUTHENTICATED_BYTES = 64 * 1024;

/**
 * Sockets that may wait to pair or say hello at once, from one address and from all. A phone
 * needs one; without a cap, one computer on the network could open thousands, each holding its
 * share of {@link UNAUTHENTICATED_BYTES} and a TLS connection, until Varys runs out of memory.
 */
const WAITING_PER_ADDRESS = 8;
const WAITING_IN_ALL = 64;

export function createSensorChannel(
  options: SensorChannelOptions,
): SocketChannel & ConnectedSensors {
  const sockets = new Map<string, WebSocket>();
  /** Sockets not yet past pairing or hello, by the address they came from. */
  const waiting = new Map<string, number>();
  let waitingTotal = 0;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const touch = (deviceId: string, host: string | undefined) => {
    if (deviceId === COMPUTER_DEVICE_ID) return;
    options.devices.touch(deviceId, host).catch((error: unknown) => {
      options.log(`could not save device state: ${errorMessage(error)}`);
    });
  };

  const register = (
    socket: WebSocket,
    device: DeviceInfo,
    host: string | undefined,
  ): AttachedSensor => {
    const previous = sockets.get(device.id);
    sockets.set(device.id, socket);
    previous?.close(CLOSE_REPLACED, "Replaced by a newer connection");
    const sensor = options.hub.attach(device.id, {
      sendJson: (message) => sendJson(socket, message),
    });
    socket.once("close", () => {
      sensor.detach();
      if (sockets.get(device.id) !== socket) return;
      sockets.delete(device.id);
      touch(device.id, host);
      changed();
    });
    touch(device.id, host);
    changed();
    return sensor;
  };

  /**
   * Answers a device's call offers one at a time. Each answer opens network sockets and gathers
   * addresses for up to a few seconds, so a device that sent offers in a loop would otherwise
   * start a call per message. An offer that comes while one is being answered waits, and a newer
   * one replaces it: the device only listens for the answer to its latest.
   */
  const callAnswerer = (socket: WebSocket, sensor: AttachedSensor, device: DeviceInfo) => {
    let answering = false;
    let next: { callId: number; offer: string } | undefined;
    const answer = (callId: number, offer: string) => {
      answering = true;
      options.calls
        .answer(offer)
        .then(
          ({ sdp, peer }) => {
            if (socket.readyState !== socket.OPEN || next !== undefined) {
              peer.close();
              return;
            }
            peer.onClose(() => options.log(`${device.name}: audio call ended`));
            sensor.call(peer);
            sendJson(socket, { type: "call-answer", callId, sdp } satisfies SensorServerMessage);
          },
          (error: unknown) => {
            options.log(`${device.name}: could not set up the audio call: ${errorMessage(error)}`);
          },
        )
        .finally(() => {
          answering = false;
          const waiting = next;
          next = undefined;
          if (waiting !== undefined && socket.readyState === socket.OPEN) {
            answer(waiting.callId, waiting.offer);
          }
        });
    };
    return (callId: number, offer: string) => {
      if (answering) next = { callId, offer };
      else answer(callId, offer);
    };
  };

  /** The ways to reach this computer, for a page to keep. */
  const ways = (): { origins?: string[] } => {
    const list = options.origins?.() ?? [];
    return list.length === 0 ? {} : { origins: list.slice(0, 16) };
  };

  const authenticate = async (
    socket: WebSocket,
    send: (message: SensorServerMessage) => void,
    message: SensorClientMessage,
    fromConsole: boolean,
    host: string | undefined,
  ): Promise<DeviceInfo | undefined> => {
    if (message.type === "hello-local") {
      if (!fromConsole) {
        send({ type: "rejected", reason: "not-local" });
        socket.close(CLOSE_REJECTED, "Only the console on this computer can say hello-local");
        return undefined;
      }
      send({
        type: "welcome",
        deviceId: COMPUTER_DEVICE_ID,
        name: COMPUTER_DEVICE_NAME,
        protocol: DEVICE_PROTOCOL,
      });
      return { id: COMPUTER_DEVICE_ID, name: COMPUTER_DEVICE_NAME, pairedAt: "" };
    }
    if ((message.protocol ?? DEVICE_PROTOCOL) > DEVICE_PROTOCOL) {
      // Before a pairing code is used up: the device can pair once Varys is updated.
      send({ type: "rejected", reason: "unsupported-protocol", protocol: DEVICE_PROTOCOL });
      socket.close(
        CLOSE_REJECTED,
        `This device speaks protocol ${message.protocol}; update Varys, which speaks ${DEVICE_PROTOCOL}`,
      );
      return undefined;
    }
    if (message.type === "pair") {
      if (!options.pairing.consume(message.pairingToken)) {
        send({ type: "rejected", reason: "invalid-pairing-code" });
        socket.close(CLOSE_REJECTED, "Invalid pairing code");
        return undefined;
      }
      // This computer's address changed, so the phone's page lost its token: it is the same
      // phone, with its name and place, not a new one.
      const returning = options.devices.returning(
        message.name,
        host,
        (id) => sockets.has(id),
        (earlier) => options.ownHosts?.().includes(earlier) ?? false,
      );
      if (returning !== undefined && host !== undefined) {
        const { device, token } = await options.devices.renew(returning.id, host);
        if (socket.readyState !== socket.OPEN) return undefined;
        options.log(`${device.name} paired again at this computer's new address`);
        send({
          type: "paired",
          deviceId: device.id,
          name: device.name,
          deviceToken: token,
          protocol: DEVICE_PROTOCOL,
          ...ways(),
        });
        return device;
      }
      const { device, token } = await options.devices.add(message.name);
      if (socket.readyState !== socket.OPEN) {
        // The phone left before it got its token: nothing could ever connect as this device.
        await options.devices.revoke(device.id);
        return undefined;
      }
      options.log(`paired a new device: ${device.name}`);
      send({
        type: "paired",
        deviceId: device.id,
        name: device.name,
        deviceToken: token,
        protocol: DEVICE_PROTOCOL,
        ...ways(),
      });
      return device;
    }
    const device = options.devices.authenticate(message.deviceToken);
    if (device === undefined) {
      send({ type: "rejected", reason: "unknown-device" });
      socket.close(CLOSE_REJECTED, "Unknown device");
      return undefined;
    }
    send({
      type: "welcome",
      deviceId: device.id,
      name: device.name,
      protocol: DEVICE_PROTOCOL,
      ...ways(),
    });
    return device;
  };

  return {
    localOnly: false,
    // A small board or a camera bridge pairs like a phone, without being a browser.
    devices: true,
    // A photo is the largest message a device sends.
    maxPayload: MAX_PHOTO_BYTES + 1024,
    accept(socket, request, fromConsole) {
      const send = (message: SensorServerMessage) => sendJson(socket, message);
      const origin = originOf(request);
      const host = hostnameOf(origin.host);
      const invalid = createInvalidMessageLimiter(socket);
      const address = request.socket.remoteAddress ?? "";
      if (
        (waiting.get(address) ?? 0) >= (options.waitingPerAddress ?? WAITING_PER_ADDRESS) ||
        waitingTotal >= (options.waitingInAll ?? WAITING_IN_ALL)
      ) {
        // As for a hello that came too late: a phone's page tries again in a moment.
        socket.close(CLOSE_TIMED_OUT, "Too many connections waiting to pair");
        return;
      }
      waiting.set(address, (waiting.get(address) ?? 0) + 1);
      waitingTotal += 1;
      let waits = true;
      const stopWaiting = () => {
        if (!waits) return;
        waits = false;
        waitingTotal -= 1;
        const left = (waiting.get(address) ?? 1) - 1;
        if (left > 0) waiting.set(address, left);
        else waiting.delete(address);
      };
      socket.once("close", stopWaiting);
      let state: "waiting" | "authenticating" | "ready" = "waiting";

      const timer = setTimeout(() => {
        // Not a rejection: the phone's page tries again, rather than giving up for good.
        if (state === "waiting") socket.close(CLOSE_TIMED_OUT, "Authentication timed out");
      }, options.authTimeoutMs ?? 10_000);
      socket.once("close", () => clearTimeout(timer));

      // Counted as the bytes arrive, so a message too large is cut off before it is all held.
      let received = 0;
      const count = (chunk: Buffer) => {
        received += chunk.length;
        if (received <= UNAUTHENTICATED_BYTES) return;
        stopCounting();
        options.log("a device sent too much before pairing or saying hello; dropped it");
        socket.terminate();
      };
      const stopCounting = () => request.socket.off("data", count);
      request.socket.on("data", count);
      socket.once("close", stopCounting);

      let session: DeviceSession | undefined;

      socket.on("message", (data, isBinary) => {
        if (session !== undefined) {
          const read = isBinary
            ? session.binary(toBuffer(data))
            : session.json(readJson(data, isBinary));
          if (!read) invalid();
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
        authenticate(socket, send, message, fromConsole, host).then(
          (device) => {
            clearTimeout(timer);
            if (device === undefined || socket.readyState !== socket.OPEN) return;
            state = "ready";
            stopCounting();
            stopWaiting();
            const sensor = register(socket, device, host);
            session = createDeviceSession({
              sensor,
              name: device.name,
              log: options.log,
              sendBinary: (bytes) => {
                if (socket.readyState === socket.OPEN) socket.send(bytes, { binary: true });
              },
              queuedBytes: () => socket.bufferedAmount,
              call: callAnswerer(socket, sensor, device),
            });
          },
          (error: unknown) => {
            options.log(`pairing failed: ${errorMessage(error)}`);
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
