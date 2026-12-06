import { MAX_PHOTO_BYTES } from "./binary.js";

// The device protocol over a program's input and output, for adapters: each message is one
// line of JSON, and a binary message is a line `{"type":"binary","bytes":N}` followed by its N
// bytes, which hold what a binary frame holds on the sensor socket. The framing comes from
// Wyoming, whose messages are a JSON line and then their payload. See docs/devices.md.

/** The longest JSON line a program may write; an event or a status is far shorter. */
export const MAX_LINE_BYTES = 64 * 1024;
/** The largest binary message: a photo with its header. */
const MAX_BINARY_BYTES = MAX_PHOTO_BYTES + 1024;

export interface StreamReader {
  /** Takes the next piece of what the program wrote. */
  push(chunk: Buffer): void;
}

export interface StreamHandlers {
  json(message: unknown): void;
  binary(bytes: Uint8Array): void;
  /**
   * What the program wrote can't be read as messages, such as a line too long or that isn't
   * JSON. What follows is still read, from the next line on.
   */
  problem(reason: string): void;
}

/** A line that announces a binary message: how many bytes follow it. */
function binaryLength(message: unknown): number | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const { type, bytes } = message as { type?: unknown; bytes?: unknown };
  if (type !== "binary") return undefined;
  return typeof bytes === "number" && Number.isInteger(bytes) ? bytes : -1;
}

export function createStreamReader(handlers: StreamHandlers): StreamReader {
  /** What arrived and isn't a whole message yet. */
  let held: Buffer[] = [];
  let heldBytes = 0;
  /** While a binary message's bytes arrive, how many it has. */
  let binary: number | undefined;
  /** A line too long is skipped up to its end. */
  let skipping = false;

  const take = (): Buffer => {
    const all = held.length === 1 ? (held[0] as Buffer) : Buffer.concat(held);
    held = [];
    heldBytes = 0;
    return all;
  };

  const line = (text: string) => {
    if (text.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      handlers.problem("wrote a line that isn't JSON");
      return;
    }
    const length = binaryLength(message);
    if (length === undefined) handlers.json(message);
    else if (length < 1 || length > MAX_BINARY_BYTES) {
      // Any bytes it sends anyway are read as lines, which aren't JSON, so the program is
      // soon started over.
      handlers.problem(`announced ${length} bytes, which is not a size Varys takes`);
    } else binary = length;
  };

  return {
    push(chunk) {
      let rest = chunk;
      while (rest.length > 0) {
        if (binary !== undefined) {
          const wanted = binary - heldBytes;
          const part = rest.subarray(0, wanted);
          held.push(part);
          heldBytes += part.length;
          rest = rest.subarray(part.length);
          if (heldBytes < binary) return;
          binary = undefined;
          handlers.binary(new Uint8Array(take()));
          continue;
        }
        const end = rest.indexOf(0x0a);
        if (end === -1) {
          if (!skipping) {
            held.push(rest);
            heldBytes += rest.length;
            if (heldBytes > MAX_LINE_BYTES) {
              handlers.problem(`wrote a line over ${MAX_LINE_BYTES / 1024} KB`);
              take();
              skipping = true;
            }
          }
          return;
        }
        const part = rest.subarray(0, end);
        rest = rest.subarray(end + 1);
        if (skipping) {
          skipping = false;
          take();
          continue;
        }
        held.push(part);
        heldBytes += part.length;
        if (heldBytes > MAX_LINE_BYTES) {
          handlers.problem(`wrote a line over ${MAX_LINE_BYTES / 1024} KB`);
          take();
          continue;
        }
        line(take().toString("utf8"));
      }
    },
  };
}

/** A JSON message as a program reads it: one line. */
export function encodeLine(message: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

/** A binary message as a program reads it: the line that announces it, then its bytes. */
export function encodeBinaryMessage(bytes: Uint8Array): Buffer {
  return Buffer.concat([encodeLine({ type: "binary", bytes: bytes.byteLength }), bytes]);
}
