import type { RawData, WebSocket } from "ws";
import type * as z from "zod/mini";

export function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Parses a text frame as JSON and validates it; anything else yields undefined. */
export function parseJsonMessage<T>(
  schema: z.ZodMiniType<T>,
  data: RawData,
  isBinary: boolean,
): T | undefined {
  if (isBinary) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(toBuffer(data).toString("utf8"));
  } catch {
    return undefined;
  }
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}

export function sendJson(socket: WebSocket, message: unknown): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

/** Closes a socket that keeps sending messages we cannot parse. */
export function createInvalidMessageLimiter(socket: WebSocket, limit = 20): () => void {
  let count = 0;
  return () => {
    count++;
    if (count >= limit) socket.close(1008, "Too many invalid messages");
  };
}
