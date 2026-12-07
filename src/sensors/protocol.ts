import * as z from "zod/mini";
import { customEventNameProblem } from "../core/events.js";

// The JSON messages a paired device and Varys send each other over the sensor WebSocket, as zod
// schemas: Varys parses everything a device sends with them before using it. docs/devices.md
// describes the protocol for people who build their own device; binary.ts holds the binary messages
// (frames, audio, photos).

/**
 * The device protocol's version, which Varys says in `welcome` and `paired`. It goes up only
 * when a change would break a device built for the one before, which then keeps working for at
 * least a year (as MCP promises its clients). Adding a message or a field doesn't change it:
 * each side skips what it doesn't know. A device that says no version speaks version 1.
 */
export const DEVICE_PROTOCOL = 1;

/** The version a device says it speaks, in `pair` or `hello`. */
const protocolVersion = z.optional(z.number().check(z.int(), z.gte(1)));

/**
 * The first message an adapter's program writes: the protocol version it speaks. See
 * adapter-device.ts.
 */
export const adapterHello = z.object({ type: z.literal("hello"), protocol: protocolVersion });

/** Messages a connected device may send that Varys can't read before it is cut off. */
export const MAX_BAD_MESSAGES = 20;

const token = z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/));

/**
 * A device's name, as it pairs or in its entry in config.json: short enough to say and to show
 * in a list, and without control characters, which would reach the log and the terminal as they
 * are.
 */
export const deviceName = z.string().check(
  z.trim(),
  z.minLength(1),
  z.maxLength(40),
  z.refine((name) => !/\p{Cc}/u.test(name), "Device names cannot contain control characters"),
);

/**
 * A name a device gives itself on the network or the computer gives a device, made fit to
 * show and say: without control characters or runs of spaces, and no longer than a paired
 * device's name may be. Undefined when nothing is left.
 */
export function cleanDeviceName(name: string): string | undefined {
  const clean = name
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const short = [...clean].slice(0, 40).join("").trim();
  return short === "" ? undefined : short;
}

/**
 * The devices with a name each: a second device called "Kitchen speaker" becomes "Kitchen
 * speaker 2", and so on, in the order of their ids, so the same one keeps the same name.
 */
export function namedApart<T extends { name: string; id?: string }>(devices: readonly T[]): T[] {
  const byName = new Map<string, T[]>();
  for (const device of devices) {
    const key = device.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), device]);
  }
  const taken = new Set(devices.map((device) => device.name.toLowerCase()));
  const named = new Map<T, string>();
  for (const same of byName.values()) {
    const ordered = [...same].sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
    ordered.forEach((device, index) => {
      if (index === 0) {
        named.set(device, device.name);
        return;
      }
      let number = index + 1;
      while (taken.has(`${device.name} ${number}`.toLowerCase())) number += 1;
      const name = `${device.name} ${number}`;
      taken.add(name.toLowerCase());
      named.set(device, name);
    });
  }
  return devices.map((device) => ({ ...device, name: named.get(device) ?? device.name }));
}

/** JSON messages a sensor page sends to the server. */
export const sensorClientMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pair"),
    pairingToken: token,
    name: deviceName,
    protocol: protocolVersion,
  }),
  z.object({ type: z.literal("hello"), deviceToken: token, protocol: protocolVersion }),
  /** The console page streaming for this computer; only accepted over loopback. */
  z.object({ type: z.literal("hello-local") }),
]);
export type SensorClientMessage = z.infer<typeof sensorClientMessage>;

const callId = z.number().check(z.int(), z.nonnegative(), z.lte(0xffffffff));
const photoId = z.number().check(z.int(), z.nonnegative(), z.lte(0xffffffff));
const sdp = z.string().check(z.minLength(1), z.maxLength(20_000));
const count = z.number().check(z.int(), z.nonnegative());
/** An event's name, as `on:` in a routine names it: `doorbell_pressed`, `motion`. */
const eventName = z
  .string()
  .check(z.refine((name) => customEventNameProblem(name) === undefined, "Not an event name"));
const sampleRate = z.number().check(z.int(), z.gte(8000), z.lte(48_000));

/** JSON messages a sensor page sends once it is connected. */
export const sensorUpdateMessage = z.discriminatedUnion("type", [
  /**
   * What the device is capturing right now, shown in the console. `speaker: false` says it
   * can't play anything, so Varys never talks through it. `photos: true` says its camera takes
   * a full-quality photo when asked (`take-photo`). `events` names the events it may send, so
   * an agent knows what a routine can run on.
   */
  z.object({
    type: z.literal("status"),
    camera: z.boolean(),
    microphone: z.boolean(),
    speaker: z.optional(z.boolean()),
    photos: z.optional(z.boolean()),
    events: z.optional(z.array(eventName).check(z.maxLength(32))),
  }),
  /**
   * Something happened at the device, such as its button being pressed: Varys publishes it as
   * an event of that name in the device's place, for the routines and waits that run on it. A
   * picture of it is sent as a frame just before. `data` is a few words about it, untrusted.
   */
  z.object({
    type: z.literal("event"),
    name: eventName,
    data: z.optional(z.string().check(z.maxLength(2000))),
  }),
  /**
   * The user is using the device right now, e.g. touched its screen: Varys counts them as being
   * at it, so its speaker speaks for the place.
   */
  z.object({ type: z.literal("in-use") }),
  /**
   * Starts the device's audio call: microphone and speaker over WebRTC, with all ICE
   * candidates in the offer. A new offer replaces the earlier call.
   */
  z.object({ type: z.literal("call-offer"), callId, sdp }),
  /**
   * For a device that can't make a call: from now on it streams its microphone as binary audio
   * messages, PCM16 mono at `sampleRate`, and with `speaker` plays Varys's speech sent to it
   * the same way. It replaces an earlier call. Unless `echoCancelling` says its microphone is
   * kept from hearing its speaker, Varys doesn't listen there while it talks.
   */
  z.object({
    type: z.literal("audio"),
    sampleRate,
    speaker: z.boolean(),
    echoCancelling: z.optional(z.boolean()),
  }),
  /**
   * The browser filled in Varys's audio because packets arrived late or not at all, which
   * the user hears as a break. Sent when it happens, at most every few seconds.
   */
  z.object({ type: z.literal("audio-gaps"), events: count, ms: count }),
  /** The device couldn't take the photo Varys asked for; Varys uses its newest frame instead. */
  z.object({
    type: z.literal("photo-failed"),
    photoId,
    reason: z.optional(z.string().check(z.maxLength(200))),
  }),
]);
export type SensorUpdateMessage = z.infer<typeof sensorUpdateMessage>;

const updateTypes: ReadonlySet<string> = new Set(
  sensorUpdateMessage.def.options.map((option) => option.def.shape.type.def.values[0] as string),
);

/**
 * Whether a message a connected device sent is of a kind this Varys doesn't know, such as one a
 * later version added: skipped, so a newer device works with an older Varys, while a message
 * of a known kind that is wrong still counts against the device.
 */
export function isUnknownMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null || !("type" in message)) return false;
  const type = (message as { type: unknown }).type;
  return typeof type === "string" && type.length <= 64 && !updateTypes.has(type);
}

const rejectionReason = z.enum([
  "invalid-pairing-code",
  "unknown-device",
  "not-local",
  /** The device speaks a newer version of the protocol than this Varys: Varys needs updating. */
  "unsupported-protocol",
]);
export type RejectionReason = z.infer<typeof rejectionReason>;

/** Device id of the computer's own camera, microphone and speaker: the console page. */
export const COMPUTER_DEVICE_ID = "computer";
/** How Varys names that device. */
export const COMPUTER_DEVICE_NAME = "This computer";

/**
 * The other ways a page can reach this computer, e.g. https://anns-mac.local:8443 and
 * https://192.168.1.20:8443: a phone whose way stops working (the computer was renamed, or got
 * another address) tries the others.
 */
const origins = z.optional(
  z
    .array(z.string().check(z.regex(/^https:\/\/[A-Za-z0-9.:[\]-]+$/), z.maxLength(100)))
    .check(z.maxLength(16)),
);

/** JSON messages the server sends to a sensor page. */
export const sensorServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("paired"),
    deviceId: z.string(),
    name: z.string(),
    deviceToken: token,
    origins,
    protocol: z.optional(z.number()),
  }),
  z.object({
    type: z.literal("welcome"),
    deviceId: z.string(),
    name: z.string(),
    origins,
    protocol: z.optional(z.number()),
    /** An adapter's settings, from its device's entry in config.json. */
    settings: z.optional(z.record(z.string(), z.unknown())),
  }),
  z.object({
    type: z.literal("rejected"),
    reason: rejectionReason,
    protocol: z.optional(z.number()),
  }),
  z.object({ type: z.literal("revoked") }),
  /** Varys's side of the call, answering the offer with the same id. */
  z.object({ type: z.literal("call-answer"), callId, sdp }),
  /**
   * Take one full-quality photo now and send it back as a photo message with this id. Only
   * sent to a device whose status said `photos: true`.
   */
  z.object({ type: z.literal("take-photo"), photoId }),
]);
export type SensorServerMessage = z.infer<typeof sensorServerMessage>;

/** Close code sent when the device was removed in the console. */
export const CLOSE_REVOKED = 4001;
/** Close code sent when the same device connected again, e.g. from another tab. */
export const CLOSE_REPLACED = 4002;
/** Close code sent when a sensor fails to authenticate. */
export const CLOSE_REJECTED = 4003;
/**
 * Close code sent when a sensor didn't pair or say hello in time, such as a phone that locked
 * as it connected. Nothing is wrong with it, so it connects again.
 */
export const CLOSE_TIMED_OUT = 4004;
