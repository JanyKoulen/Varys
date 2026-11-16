// The Google Cast protocol, as far as Varys speaks it: each message is a small protobuf
// (CastMessage) behind a 4-byte big-endian length, over TLS to the speaker's port 8009. Every
// payload Varys sends or reads is JSON text, so only the text form is written and read here.

/** One Cast message with a JSON text payload. */
export interface CastMessage {
  sourceId: string;
  destinationId: string;
  namespace: string;
  /** The JSON text. */
  data: string;
}

export const castNamespaces = {
  connection: "urn:x-cast:com.google.cast.tp.connection",
  heartbeat: "urn:x-cast:com.google.cast.tp.heartbeat",
  receiver: "urn:x-cast:com.google.cast.receiver",
  media: "urn:x-cast:com.google.cast.media",
} as const;

/** Google's own player for a plain audio or video address, on every Cast speaker and screen. */
export const DEFAULT_MEDIA_RECEIVER = "CC1AD845";

/** A message is never near this size; a longer length means the stream is out of step. */
const MAX_MESSAGE = 64 * 1024;

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return bytes;
}

function textField(field: number, text: string): number[] {
  const bytes = Buffer.from(text, "utf8");
  return [(field << 3) | 2, ...varint(bytes.length), ...bytes];
}

/** The message as it goes on the wire, length first. */
export function encodeCastMessage(message: CastMessage): Buffer {
  const body = Buffer.from([
    // protocol_version: CASTV2_1_0
    0x08,
    0x00,
    ...textField(2, message.sourceId),
    ...textField(3, message.destinationId),
    ...textField(4, message.namespace),
    // payload_type: STRING
    0x28,
    0x00,
    ...textField(6, message.data),
  ]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

/** Reads one CastMessage body; undefined when it isn't one, or carries no text. */
export function decodeCastMessage(body: Uint8Array): CastMessage | undefined {
  const fields = new Map<number, string>();
  let at = 0;
  const readVarint = (): number | undefined => {
    let value = 0;
    let scale = 1;
    for (let count = 0; count < 8; count += 1) {
      const byte = body[at];
      if (byte === undefined) return undefined;
      at += 1;
      value += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return value;
      scale *= 128;
    }
    return undefined;
  };
  while (at < body.length) {
    const key = readVarint();
    if (key === undefined) return undefined;
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      if (readVarint() === undefined) return undefined;
    } else if (wire === 2) {
      const length = readVarint();
      if (length === undefined || at + length > body.length) return undefined;
      fields.set(field, Buffer.from(body.subarray(at, at + length)).toString("utf8"));
      at += length;
    } else {
      return undefined;
    }
  }
  const data = fields.get(6);
  if (data === undefined) return undefined;
  return {
    sourceId: fields.get(2) ?? "",
    destinationId: fields.get(3) ?? "",
    namespace: fields.get(4) ?? "",
    data,
  };
}

/**
 * Splits what arrives on the connection into messages. Throws when a length can't be right,
 * after which the connection is no use.
 */
export function createCastReader(onMessage: (message: CastMessage) => void) {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0);
      if (length > MAX_MESSAGE) throw new Error("the speaker sent something that isn't Cast");
      if (pending.length < 4 + length) return;
      const message = decodeCastMessage(pending.subarray(4, 4 + length));
      pending = pending.subarray(4 + length);
      if (message !== undefined) onMessage(message);
    }
  };
}
