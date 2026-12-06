import { encodeAudio, isUnknownBinary, sensorBinaryMessage } from "./binary.js";
import type { AttachedSensor } from "./hub.js";
import { isUnknownMessage, sensorUpdateMessage } from "./protocol.js";
import { createSocketAudioPeer, type SocketAudioPeer } from "./socket-audio.js";

// What a connected device says, read the same way however it reaches Varys: over the sensor
// socket, as a phone or a board does, or over an adapter program's output. Each message is checked
// against protocol.ts and binary.ts and handed to the device's place in the hub. A message of a
// kind Varys doesn't know is skipped; one of a kind it knows that is wrong is refused, so the
// transport can count it against the device.

export interface DeviceSessionOptions {
  /** The device in the hub. */
  sensor: Pick<
    AttachedSensor,
    "status" | "frame" | "photo" | "photoFailed" | "call" | "event" | "inUse"
  >;
  /** Its name, for the log. */
  name: string;
  log: (line: string) => void;
  /** Sends the device a binary message, such as a piece of Varys's speech. */
  sendBinary: (bytes: Uint8Array) => void;
  /** Bytes still waiting to go out to the device, so speech it can't keep up with is dropped. */
  queuedBytes?: () => number;
  /**
   * Answers a WebRTC call offer, where the transport can make calls; elsewhere an offer is
   * refused.
   */
  call?: (callId: number, sdp: string) => void;
}

export interface DeviceSession {
  /** A JSON message the device sent; false when it is of a kind Varys knows but can't read. */
  json(message: unknown): boolean;
  /** A binary message the device sent; false as for `json`. */
  binary(bytes: Uint8Array): boolean;
  /** The device is gone: its plain audio ends. */
  close(): void;
}

export function createDeviceSession(options: DeviceSessionOptions): DeviceSession {
  const { sensor, name, log } = options;
  /** Its plain audio, once it said how it sends it. */
  let audio: SocketAudioPeer | undefined;

  /** Plain audio, for a device that can't make a call. */
  const streamAudio = (settings: {
    sampleRate: number;
    speaker: boolean;
    echoCancelling?: boolean | undefined;
  }) => {
    const bytesPerSecond = settings.sampleRate * 2;
    const peer = createSocketAudioPeer({
      sampleRate: settings.sampleRate,
      speaker: settings.speaker,
      echoCancelling: settings.echoCancelling ?? false,
      send: (samples) => options.sendBinary(encodeAudio(samples)),
      backlog: () => (options.queuedBytes?.() ?? 0) / bytesPerSecond,
    });
    audio = peer;
    peer.onClose(() => {
      if (audio === peer) audio = undefined;
    });
    sensor.call(peer);
  };

  return {
    close() {
      audio?.close();
    },
    binary(bytes) {
      const parsed = sensorBinaryMessage.safeParse(bytes);
      // A kind a newer device knows is skipped; one this Varys knows that is wrong is not.
      if (!parsed.success) return isUnknownBinary(bytes);
      const message = parsed.data;
      if (message.kind === "frame") sensor.frame(message.jpeg);
      else if (message.kind === "photo")
        sensor.photo(message.photoId, message.photo, message.preview);
      // Audio before the device said how it sends it can't be understood.
      else if (audio === undefined) return false;
      else audio.hear(message.samples);
      return true;
    },
    json(json) {
      const parsed = sensorUpdateMessage.safeParse(json);
      if (!parsed.success) return isUnknownMessage(json);
      const message = parsed.data;
      switch (message.type) {
        case "status":
          sensor.status({
            camera: message.camera,
            microphone: message.microphone,
            speaker: message.speaker,
            photos: message.photos,
            events: message.events,
          });
          break;
        case "event":
          sensor.event({ name: message.name, data: message.data });
          break;
        case "in-use":
          sensor.inUse();
          break;
        case "photo-failed":
          log(`${name} couldn't take a photo: ${message.reason ?? "no reason given"}`);
          sensor.photoFailed(message.photoId, message.reason);
          break;
        case "audio":
          streamAudio(message);
          break;
        case "call-offer":
          if (options.call === undefined) return false;
          options.call(message.callId, message.sdp);
          break;
        case "audio-gaps":
          if (message.events > 0) {
            log(
              `${name} lost Varys's audio on the network ${message.events} time${message.events === 1 ? "" : "s"} (${message.ms} ms filled in)`,
            );
          }
          break;
      }
      return true;
    },
  };
}
