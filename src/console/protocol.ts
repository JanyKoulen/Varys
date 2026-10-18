import * as z from "zod/mini";

/** Messages the console page sends to the server. */
export const consoleClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("refresh") }),
]);
export type ConsoleClientMessage = z.infer<typeof consoleClientMessage>;

/** Messages the server sends to the console page. */
export const consoleServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("status"),
    /** Addresses where phones on the same network can reach the sensor page. */
    sensorUrls: z.array(z.string()),
  }),
]);
export type ConsoleServerMessage = z.infer<typeof consoleServerMessage>;
