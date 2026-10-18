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
]);
export type SensorClientMessage = z.infer<typeof sensorClientMessage>;

export const rejectionReason = z.enum(["invalid-pairing-code", "unknown-device"]);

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
]);
export type SensorServerMessage = z.infer<typeof sensorServerMessage>;

/** Close code sent when the device was removed in the console. */
export const CLOSE_REVOKED = 4001;
/** Close code sent when the same device connected again, e.g. from another tab. */
export const CLOSE_REPLACED = 4002;
/** Close code sent when a sensor fails to authenticate. */
export const CLOSE_REJECTED = 4003;
