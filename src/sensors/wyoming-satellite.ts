import { isIP, type Socket, connect as tcpConnect } from "node:net";
import { z } from "zod";
import type { AudioStream } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import { type DeviceKind, type DeviceTools, deviceIdFrom, deviceName } from "./device-kind.js";
import type { SpeechPlayer } from "./hub.js";
import { createResampler, floatToPcm16, pcm16ToMono } from "./pcm.js";
import { createMicrophonePeer } from "./program-runner.js";
import {
  audioFormatSchema,
  createEventReader,
  encodeEvent,
  type WyomingEvent,
} from "./wyoming-protocol.js";

// A voice satellite, as Home Assistant's are: a Raspberry Pi or a speaker with a microphone that
// runs wyoming-satellite (or anything else that speaks Wyoming as a satellite) and waits for a
// server on port 10700. Varys connects to it as Home Assistant would, has it stream what its
// microphone hears, and sends it what to say. Varys hears "Hey Varys" itself, so the satellite
// runs without a wake word of its own. A satellite talks to one server at a time: one that
// Home Assistant uses is taken out of Home Assistant first. See docs/devices.md.

export const DEFAULT_PORT = 10_700;

/** `host` or `host:port`, `[v6]:port` for an IPv6 address with a port. */
function parseAddress(address: string): { host: string; port: number } | undefined {
  const bracketed = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(address);
  const plain = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(address);
  const match = bracketed ?? (isIP(address) === 6 ? [address, address] : plain);
  if (match === null || match[1] === undefined) return undefined;
  const port = match[2] === undefined ? DEFAULT_PORT : Number(match[2]);
  return port >= 1 && port <= 65_535 ? { host: match[1], port } : undefined;
}

/** One entry of `satellites` in config.json. */
export const satelliteEntry = z
  .object({
    name: deviceName,
    /** Where the satellite waits: its address, with `:port` when not 10700. */
    address: z.string().refine((address) => parseAddress(address) !== undefined, {
      message: "must be an address such as 192.168.1.40 or kitchen-pi.local:10700",
    }),
    /** Whether Varys speaks through it; false for a satellite without a speaker. */
    speaker: z.boolean().exactOptional(),
    /** Whether its microphone doesn't hear its speaker; otherwise Varys doesn't listen meanwhile. */
    echoCancelling: z.boolean().exactOptional(),
  })
  .strict();

export type SatelliteSettings = z.infer<typeof satelliteEntry>;

const RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;
const STALL_MS = 20_000;
/** How a line plays when the satellite doesn't say: wyoming-satellite's own default. */
const DEFAULT_SPEAKER_FORMAT = { rate: 22_050, width: 2, channels: 1 };
/** After the last of a line is sent, it has played by the time its length has passed, and this. */
const PLAY_TAIL_MS = 500;

/** A line's audio in the satellite's format, from Varys's speech at whatever rate it comes. */
function speakerAudio(
  samples: Int16Array,
  channels: number,
  resample: (input: Float32Array) => Float32Array,
  outChannels: number,
): Buffer {
  const mono = floatToPcm16(resample(pcm16ToMono(samples, channels)));
  const out = new Int16Array(mono.length * outChannels);
  for (let i = 0; i < mono.length; i++) {
    for (let channel = 0; channel < outChannels; channel++) {
      out[i * outChannels + channel] = mono[i] ?? 0;
    }
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

interface Connection {
  send(event: WyomingEvent): void;
  /** How the satellite plays a line, as it asked when it started streaming. */
  speakerFormat: { rate: number; width: number; channels: number };
  /** Called when the satellite says the line has played. */
  onPlayed?: () => void;
}

/** Wyoming voice satellites: `satellites` in config.json. */
export const satelliteKind: DeviceKind<SatelliteSettings> = {
  key: "satellites",
  noun: "satellite",
  example: 'varys devices add satellite "Kitchen" --address 192.168.1.40',
  entry: satelliteEntry,
  deviceId: (entry) => deviceIdFrom("satellite", entry.name),
  start(entry, link, tools: DeviceTools) {
    const { name } = entry;
    const where = parseAddress(entry.address) ?? { host: entry.address, port: DEFAULT_PORT };
    const speaks = entry.speaker !== false;
    const retryMs = tools.retryMs ?? RETRY_MS;
    const stallMs = tools.stallMs ?? STALL_MS;
    const mic = createMicrophonePeer(16_000, entry.echoCancelling ?? !speaks);
    link.call(mic.peer);
    let connection: Connection | undefined;
    let socket: Socket | undefined;
    let microphone = false;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = retryMs;
    let everLive = false;
    let reported = false;
    const say = () =>
      link.status({ camera: false, microphone, speaker: speaks && connection !== undefined });

    const player: SpeechPlayer = {
      async play(audio: AudioStream, signal?: AbortSignal) {
        const current = connection;
        if (current === undefined) throw new Error(`${name} isn't connected`);
        // Read anew each time: Varys may stop talking at any point of the line.
        const aborted = () => signal?.aborted === true;
        if (aborted()) return;
        const format = current.speakerFormat;
        const resamplers = new Map<number, (input: Float32Array) => Float32Array>();
        let samplesSent = 0;
        const started = Date.now();
        current.send({ type: "audio-start", data: { ...format, timestamp: 0 } });
        const chunks = audio[Symbol.asyncIterator]();
        const stopped = new Promise<"stopped">((resolve) => {
          signal?.addEventListener("abort", () => resolve("stopped"), { once: true });
        });
        for (;;) {
          const next = await Promise.race([chunks.next(), stopped]);
          if (next === "stopped" || next.done === true || connection !== current) break;
          const chunk = next.value;
          let resample = resamplers.get(chunk.sampleRate);
          if (resample === undefined) {
            resample = createResampler(chunk.sampleRate, format.rate);
            resamplers.set(chunk.sampleRate, resample);
          }
          const payload = speakerAudio(chunk.samples, chunk.channels, resample, format.channels);
          if (payload.length === 0) continue;
          current.send({
            type: "audio-chunk",
            data: { ...format, timestamp: Math.round((samplesSent / format.rate) * 1000) },
            payload,
          });
          samplesSent += payload.length / (2 * format.channels);
        }
        void chunks.return?.()?.catch(() => {});
        current.send({ type: "audio-stop", data: {} });
        if (aborted() || connection !== current) return;
        // It has played when the satellite says so, or once its length has passed.
        const length = (samplesSent / format.rate) * 1000;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            if (current.onPlayed === done) delete current.onPlayed;
            resolve();
          };
          const timer = setTimeout(done, Math.max(0, started + length + PLAY_TAIL_MS - Date.now()));
          current.onPlayed = done;
          signal?.addEventListener("abort", done, { once: true });
        });
      },
    };
    if (speaks) link.player(player);

    const lost = (reason: string) => {
      socket = undefined;
      connection = undefined;
      microphone = false;
      say();
      if (closed) return;
      if (!reported) {
        tools.log(
          `${name}: ${everLive ? "lost the satellite" : "can't reach the satellite"} (${reason}); trying again`,
        );
        reported = true;
      }
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    };

    const open = () => {
      if (closed) return;
      const read = createEventReader();
      const current: Connection = {
        send: (event) => {
          if (!next.destroyed) next.write(encodeEvent(event));
        },
        speakerFormat: DEFAULT_SPEAKER_FORMAT,
      };
      /** Why Varys dropped the connection itself. */
      let ended: string | undefined;
      let failure: string | undefined;
      let connected = false;
      let heard = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const watch = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          ended = `nothing for ${Math.round(stallMs / 1000)} seconds`;
          next.destroy();
        }, stallMs);
      };
      const next = tcpConnect({ host: where.host, port: where.port });
      socket = next;
      next.setNoDelay(true);
      next.on("connect", () => {
        watch();
        connected = true;
        connection = current;
        // Streams what its microphone hears from now on; Varys listens for its wake word.
        current.send({ type: "describe", data: {} });
        current.send({ type: "run-satellite", data: {} });
        say();
      });
      next.on("data", (chunk: Buffer) => {
        watch();
        heard = true;
        let events: WyomingEvent[];
        try {
          events = read(chunk);
        } catch (error) {
          ended = `it sent something that isn't Wyoming: ${errorMessage(error)}`;
          next.destroy();
          return;
        }
        for (const event of events) {
          if (event.type === "audio-chunk") {
            const format = audioFormatSchema.safeParse(event.data);
            if (!format.success || format.data.width !== 2 || event.payload === undefined) continue;
            const { payload } = event;
            const samples = new Int16Array(Math.floor(payload.length / 2));
            for (let i = 0; i < samples.length; i++) samples[i] = payload.readInt16LE(i * 2);
            mic.heard(samples, format.data.channels, format.data.rate);
            if (!microphone) {
              microphone = true;
              delay = retryMs;
              if (!everLive) tools.log(`${name}: satellite on`);
              else if (reported) tools.log(`${name}: the satellite is back`);
              everLive = true;
              reported = false;
              say();
            }
          } else if (event.type === "ping") {
            current.send({
              type: "pong",
              data: typeof event.data.text === "string" ? { text: event.data.text } : {},
            });
          } else if (event.type === "run-pipeline") {
            // It says how it plays a line.
            const format = audioFormatSchema.safeParse(event.data.snd_format);
            if (format.success && format.data.width === 2 && format.data.channels <= 2) {
              current.speakerFormat = format.data;
            }
          } else if (event.type === "played") current.onPlayed?.();
        }
      });
      next.on("error", (error) => {
        failure ??= errorMessage(error);
      });
      next.on("close", () => {
        clearTimeout(watchdog);
        if (socket !== next) return;
        // A satellite that already has a server, such as Home Assistant, closes (or resets) the
        // connection at once, before saying anything.
        const taken = "it closed the connection; is Home Assistant using it?";
        lost(ended ?? (connected && !heard ? taken : (failure ?? taken)));
      });
    };
    open();

    return {
      close() {
        closed = true;
        clearTimeout(retry);
        socket?.destroy();
        mic.peer.close();
      },
    };
  },
};
