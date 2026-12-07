import type { RawData, WebSocket } from "ws";
import type * as z from "zod/mini";
import { MAX_BAD_MESSAGES } from "../sensors/protocol.js";

export function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** A text frame's JSON, unchecked; undefined for a binary frame or one that isn't JSON. */
export function readJson(data: RawData, isBinary: boolean): unknown {
  if (isBinary) return undefined;
  try {
    return JSON.parse(toBuffer(data).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** Parses a text frame as JSON and validates it; anything else yields undefined. */
export function parseJsonMessage<T>(
  schema: z.ZodMiniType<T>,
  data: RawData,
  isBinary: boolean,
): T | undefined {
  const value = readJson(data, isBinary);
  if (value === undefined) return undefined;
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}

export function sendJson(socket: WebSocket, message: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

/** Closes a socket that keeps sending messages we cannot parse. */
export function createInvalidMessageLimiter(
  socket: WebSocket,
  limit = MAX_BAD_MESSAGES,
): () => void {
  let count = 0;
  return () => {
    count++;
    if (count >= limit) socket.close(1008, "Too many invalid messages");
  };
}
