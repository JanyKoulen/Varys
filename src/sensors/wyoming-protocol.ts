import { z } from "zod";

// The Wyoming protocol, which Home Assistant's voice satellites speak over TCP: each event is a
// JSON header on one line, then as many bytes of more JSON data and of payload (raw audio) as
// the header says. What a satellite sends is untrusted: every header is checked, and a stream
// that breaks the limits below is given up on rather than buffered.
// https://github.com/OHF-Voice/wyoming

/** A header line longer than this isn't Wyoming. */
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_DATA_BYTES = 64 * 1024;
/** A second of 48 kHz stereo 16-bit audio, far more than one chunk holds. */
const MAX_PAYLOAD_BYTES = 192_000;

const length = z.number().int().min(0);

const headerSchema = z.object({
  type: z.string().min(1).max(64),
  data: z.record(z.string(), z.unknown()).exactOptional(),
  data_length: length.max(MAX_DATA_BYTES).exactOptional(),
  payload_length: length.max(MAX_PAYLOAD_BYTES).exactOptional(),
});

/** The format of audio in `audio-start` and `audio-chunk`. */
export const audioFormatSchema = z.object({
  rate: z.number().int().min(8000).max(48_000),
  width: z.number().int().min(1).max(4),
  channels: z.number().int().min(1).max(8),
});

export interface WyomingEvent {
  type: string;
  data: Record<string, unknown>;
  payload?: Buffer;
}

/** The event as the bytes that go on the wire. */
export function encodeEvent(event: WyomingEvent): Buffer {
  const header = {
    type: event.type,
    ...(Object.keys(event.data).length > 0 ? { data: event.data } : {}),
    ...(event.payload === undefined ? {} : { payload_length: event.payload.length }),
  };
  const line = Buffer.from(`${JSON.stringify(header)}\n`, "utf8");
  return event.payload === undefined ? line : Buffer.concat([line, event.payload]);
}

/**
 * Reads events from a stream of bytes as they arrive, however they are cut. Each call takes the
 * next bytes and returns the events now whole. Throws once the stream isn't Wyoming, or breaks
 * its limits; the connection is then to be closed.
 */
export function createEventReader(): (chunk: Buffer) => WyomingEvent[] {
  let buffer: Buffer = Buffer.alloc(0);
  /** The header read, waiting for its data and payload. */
  let pending:
    | { header: z.infer<typeof headerSchema>; dataLength: number; payloadLength: number }
    | undefined;
  return (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    const events: WyomingEvent[] = [];
    for (;;) {
      if (pending === undefined) {
        const end = buffer.indexOf(0x0a);
        if (end < 0) {
          if (buffer.length > MAX_HEADER_BYTES) throw new Error("a header line is too long");
          return events;
        }
        if (end > MAX_HEADER_BYTES) throw new Error("a header line is too long");
        let json: unknown;
        try {
          json = JSON.parse(buffer.subarray(0, end).toString("utf8"));
        } catch {
          throw new Error("a header isn't JSON");
        }
        const header = headerSchema.safeParse(json);
        if (!header.success) throw new Error("a header isn't a Wyoming event's");
        buffer = buffer.subarray(end + 1);
        pending = {
          header: header.data,
          dataLength: header.data.data_length ?? 0,
          payloadLength: header.data.payload_length ?? 0,
        };
      }
      const { header, dataLength, payloadLength } = pending;
      if (buffer.length < dataLength + payloadLength) return events;
      let data: Record<string, unknown> = { ...header.data };
      if (dataLength > 0) {
        let extra: unknown;
        try {
          extra = JSON.parse(buffer.subarray(0, dataLength).toString("utf8"));
        } catch {
          throw new Error("an event's data isn't JSON");
        }
        const record = z.record(z.string(), z.unknown()).safeParse(extra);
        if (!record.success) throw new Error("an event's data isn't an object");
        data = { ...data, ...record.data };
      }
      const payload =
        payloadLength > 0
          ? Buffer.from(buffer.subarray(dataLength, dataLength + payloadLength))
          : undefined;
      buffer = buffer.subarray(dataLength + payloadLength);
      pending = undefined;
      events.push({ type: header.type, data, ...(payload === undefined ? {} : { payload }) });
    }
  };
}
