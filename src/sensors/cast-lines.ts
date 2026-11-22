import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AudioStream } from "../core/providers.js";

// How a Cast speaker gets Varys's lines: Cast plays an address rather than a live stream, so
// each line becomes a WAV file, served once at an address nobody can guess (cast-speaker.ts).

/** A line's audio as a WAV file: 16-bit PCM at the rate it came in. */
export async function wavOf(audio: AudioStream, signal?: AbortSignal): Promise<Buffer | undefined> {
  const parts: Buffer[] = [];
  let sampleRate = 24_000;
  let channels = 1;
  let first = true;
  for await (const chunk of audio) {
    if (signal?.aborted === true) return undefined;
    if (first) {
      sampleRate = chunk.sampleRate;
      channels = chunk.channels;
      first = false;
    }
    parts.push(
      Buffer.from(chunk.samples.buffer, chunk.samples.byteOffset, chunk.samples.byteLength),
    );
  }
  const data = Buffer.concat(parts);
  if (data.length === 0) return undefined;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** How long a WAV file plays, in milliseconds. */
export function playLength(wav: Buffer): number {
  const bytesPerSecond = wav.readUInt32LE(28);
  return bytesPerSecond === 0 ? 0 : ((wav.length - 44) / bytesPerSecond) * 1000;
}

/**
 * Serves each line's WAV file at an address nobody can guess, for as long as it plays. Plain
 * http: Cast speakers don't trust Varys's own certificate.
 */
export interface LineServer {
  /** The path the file is served at, until `drop`. */
  offer(wav: Buffer): string;
  drop(path: string): void;
  /** The port, once listening. */
  port(): Promise<number>;
  close(): void;
}

export function createLineServer(): LineServer {
  const files = new Map<string, Buffer>();
  let server: Server | undefined;
  let listening: Promise<number> | undefined;
  return {
    offer(wav) {
      const path = `/cast/${randomBytes(16).toString("hex")}.wav`;
      files.set(path, wav);
      return path;
    },
    drop: (path) => {
      files.delete(path);
    },
    port() {
      listening ??= new Promise<number>((resolve, reject) => {
        server = createServer((request, response) => {
          const wav = files.get(request.url ?? "");
          if (wav === undefined || (request.method !== "GET" && request.method !== "HEAD")) {
            response.writeHead(404).end();
            return;
          }
          response.writeHead(200, {
            "Content-Type": "audio/wav",
            "Content-Length": wav.length,
            "Cache-Control": "no-store",
          });
          response.end(request.method === "HEAD" ? undefined : wav);
        });
        server.once("error", reject);
        server.listen(0, () => resolve((server?.address() as AddressInfo | null)?.port ?? 0));
      });
      return listening;
    },
    close() {
      server?.close();
      files.clear();
    },
  };
}
