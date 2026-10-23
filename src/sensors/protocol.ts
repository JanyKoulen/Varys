import * as z from "zod/mini";

const token = z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/));

export const deviceName = z.string().check(
  z.trim(),
  z.minLength(1),
  z.maxLength(40),
  z.refine((name) => !/\p{Cc}/u.test(name), "Device names cannot contain control characters"),
);

/** JSON messages a sensor page sends to the server. */
export const sensorClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pair"), pairingToken: token, name: deviceName }),
  z.object({ type: z.literal("hello"), deviceToken: token }),
  /** The console page streaming for this computer; only accepted over loopback. */
  z.object({ type: z.literal("hello-local") }),
]);
export type SensorClientMessage = z.infer<typeof sensorClientMessage>;

const streamId = z.number().check(z.int(), z.nonnegative(), z.lte(0xffffffff));

/** JSON messages a sensor page sends once it is connected. */
export const sensorUpdateMessage = z.discriminatedUnion("type", [
  /** What the page is capturing right now, shown in the console. */
  z.object({ type: z.literal("status"), camera: z.boolean(), microphone: z.boolean() }),
  /**
   * Everything sent for this playback stream has finished playing. `gaps` counts the times
   * the page ran out of audio partway through, which the user hears as a break or a tick.
   */
  z.object({
    type: z.literal("played"),
    streamId,
    gaps: z.optional(z.number().check(z.int(), z.nonnegative())),
  }),
]);
export type SensorUpdateMessage = z.infer<typeof sensorUpdateMessage>;

export const rejectionReason = z.enum(["invalid-pairing-code", "unknown-device", "not-local"]);
export type RejectionReason = z.infer<typeof rejectionReason>;

/** Device id of the computer's own camera, microphone and speaker. */
export const COMPUTER_DEVICE_ID = "computer";

/** JSON messages the server sends to a sensor page. */
export const sensorServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("paired"),
    deviceId: z.string(),
    name: z.string(),
    deviceToken: token,
  }),
  z.object({ type: z.literal("welcome"), deviceId: z.string(), name: z.string() }),
  z.object({ type: z.literal("rejected"), reason: rejectionReason }),
  z.object({ type: z.literal("revoked") }),
  /** No more chunks follow for this stream; reply with `played` once they finish. */
  z.object({ type: z.literal("play-end"), streamId }),
  /** Stop playing this stream now, including what is already queued; no `played` is needed. */
  z.object({ type: z.literal("play-stop"), streamId }),
]);
export type SensorServerMessage = z.infer<typeof sensorServerMessage>;

/** Close code sent when the device was removed in the console. */
export const CLOSE_REVOKED = 4001;
/** Close code sent when the same device connected again, e.g. from another tab. */
export const CLOSE_REPLACED = 4002;
/** Close code sent when a sensor fails to authenticate. */
export const CLOSE_REJECTED = 4003;
