import { spawn as spawnProcess } from "node:child_process";
import { z } from "zod";
import type { AudioStream } from "../core/providers.js";
import { type DeviceKind, type DeviceTools, deviceIdFrom } from "./device-kind.js";
import { eachLine, pcm16Bytes, stopProcess } from "./helper-process.js";
import type { SpeechPlayer } from "./hub.js";
import { createJpegSplitter } from "./jpeg-stream.js";
import { createResampler, floatToPcm16, pcm16ToMono } from "./pcm.js";
import {
  commandOf,
  createMicrophonePeer,
  failureOf,
  keepRunning,
  splitCommand,
} from "./program-runner.js";
import { deviceName } from "./protocol.js";

// Any program as a microphone, a speaker or a camera: whatever can record, play or film from
// the command line becomes a device, so Varys needs no code of its own for each make of device.
// A microphone's program writes raw audio to its output, a speaker's reads Varys's speech from
// its input, a camera's writes JPEG pictures, one after the other, as an MJPEG stream does. A
// USB or Bluetooth microphone through `arecord` or `parec`, a Bluetooth speaker through `paplay`,
// a Snapcast pipe, a Raspberry Pi's camera through `rpicam-vid`: each is one line of config.json.
// The idea comes from go2rtc's `exec:` sources and Wyoming satellites' `--mic-command` and
// `--snd-command`. See docs/devices.md.

/**
 * A program and its arguments: one string, split at spaces, with quotes around an argument that
 * holds spaces, or a list of them as they are. It runs as it is, never through a shell.
 */
const programCommand = z.union([
  z.string().refine((text) => splitCommand(text) !== undefined, {
    message: "must name a program, with any quotes closed",
  }),
  z.array(z.string().min(1)).min(1),
]);

/** One entry of `programs` in config.json. */
export const programDeviceEntry = z
  .object({
    name: deviceName,
    /** Writes what the microphone hears to its output: raw PCM16 little-endian, one channel. */
    microphone: programCommand.optional(),
    /** Plays what it reads from its input, in the same form; started for each line Varys says. */
    speaker: programCommand.optional(),
    /** Writes JPEG pictures to its output, one after the other. */
    camera: programCommand.optional(),
    /** Samples a second, both ways; 16000 by default, all Varys needs to hear well. */
    sampleRate: z.number().int().min(8000).max(48_000).optional(),
    /**
     * Whether the microphone is kept from hearing the speaker, by headphones or its own echo
     * cancelling. Otherwise Varys doesn't listen to it while it speaks through the speaker.
     */
    echoCancelling: z.boolean().optional(),
  })
  .strict()
  .refine(
    (entry) =>
      entry.microphone !== undefined || entry.speaker !== undefined || entry.camera !== undefined,
    { message: "needs a microphone, speaker or camera program" },
  );

export type ProgramDeviceSettings = z.infer<typeof programDeviceEntry>;

const DEFAULT_SAMPLE_RATE = 16_000;

function wasStopped(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * A speaker whose program plays one line: Varys starts it for each line, writes the line to it,
 * and the line has played when the program has finished. That way the speaker is free between
 * lines, as a Bluetooth speaker that sleeps or a Snapcast pipe wants.
 */
function createProgramPlayer(
  name: string,
  command: [string, ...string[]],
  sampleRate: number,
  tools: DeviceTools,
): SpeechPlayer {
  const spawn = tools.spawn ?? spawnProcess;
  const [program, ...args] = command;
  let failing = false;
  return {
    async play(audio: AudioStream, signal?: AbortSignal) {
      if (signal?.aborted === true) return;
      const child = spawn(program, args, {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
      });
      let lastSaid: string | undefined;
      eachLine(child.stderr, (line) => {
        lastSaid = line;
      });
      // An early end, e.g. a program that couldn't open the speaker, stops the writing too.
      const exited = new Promise<{ code: number | null; error?: unknown }>((resolve) => {
        child.once("error", (error) => resolve({ code: null, error }));
        child.once("close", (code) => resolve({ code }));
      });
      let over = false;
      void exited.then(() => {
        over = true;
      });
      child.stdin?.on("error", () => {});
      const stopped = new Promise<"stopped">((resolve) => {
        signal?.addEventListener("abort", () => resolve("stopped"), { once: true });
      });
      void stopped.then(() => stopProcess(child));
      const resamplers = new Map<number, (input: Float32Array) => Float32Array>();
      const chunks = audio[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await Promise.race([chunks.next(), stopped, exited]);
          if (over || next === "stopped" || "code" in next || next.done === true) break;
          const { samples, channels, sampleRate: rate } = next.value;
          let resample = resamplers.get(rate);
          if (resample === undefined) {
            resample = createResampler(rate, sampleRate);
            resamplers.set(rate, resample);
          }
          const bytes = pcm16Bytes(floatToPcm16(resample(pcm16ToMono(samples, channels))));
          if (bytes.length > 0 && child.stdin?.write(bytes) === false) {
            await Promise.race([
              new Promise((resolve) => child.stdin?.once("drain", resolve)),
              stopped,
              exited,
            ]);
          }
        }
      } finally {
        void chunks.return?.()?.catch(() => {});
        child.stdin?.end();
      }
      const result = await Promise.race([exited, stopped]);
      // Stopped on purpose: however the program ended then, the line is done.
      if (result === "stopped" || wasStopped(signal)) return;
      if (result.error !== undefined || (result.code !== 0 && result.code !== null)) {
        const reason = failureOf(command, result.error, lastSaid);
        if (!failing) tools.log(`${name}: its speaker program failed (${reason})`);
        failing = true;
        throw new Error(`${name} couldn't play the line: ${reason}`);
      }
      if (failing) tools.log(`${name}: the speaker plays again`);
      failing = false;
    },
  };
}

/** Any program as a microphone, a speaker or a camera: `programs` in config.json. */
export const programDeviceKind: DeviceKind<ProgramDeviceSettings> = {
  key: "programs",
  noun: "program",
  example:
    'varys devices add program "Kitchen mic" --microphone "arecord -q -r 16000 -c 1 -f S16_LE -t raw"',
  entry: programDeviceEntry,
  deviceId: (entry) => deviceIdFrom("program", entry.name),
  start(entry, link, tools) {
    const sampleRate = entry.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const speaker = entry.speaker !== undefined;
    let camera = false;
    let microphone = false;
    const say = () => link.status({ camera, microphone, speaker });
    if (entry.speaker !== undefined) {
      link.player(createProgramPlayer(entry.name, commandOf(entry.speaker), sampleRate, tools));
      say();
    }
    const stops: (() => void)[] = [];
    if (entry.microphone !== undefined) {
      // Without echo cancelling, Varys doesn't listen to the microphone while its own speaker
      // talks; with no speaker of its own, there is no echo to cancel.
      const mic = createMicrophonePeer(sampleRate, entry.echoCancelling ?? !speaker);
      link.call(mic.peer);
      stops.push(() => mic.peer.close());
      stops.push(
        keepRunning(
          entry.name,
          {
            what: "microphone",
            command: commandOf(entry.microphone),
            onStart: () => mic.restart(),
            onOutput: (chunk) => mic.hear(chunk),
            onLive(live) {
              microphone = live;
              say();
            },
          },
          tools,
        ),
      );
    }
    if (entry.camera !== undefined) {
      const picture = () => createJpegSplitter((jpeg) => link.frame(jpeg));
      let split = picture();
      stops.push(
        keepRunning(
          entry.name,
          {
            what: "camera",
            command: commandOf(entry.camera),
            onStart() {
              split = picture();
            },
            onOutput: (chunk) => split(chunk),
            onLive(live) {
              camera = live;
              say();
            },
          },
          tools,
        ),
      );
    }
    return {
      close() {
        for (const stopped of stops) stopped();
      },
    };
  },
};
