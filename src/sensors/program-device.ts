import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { z } from "zod";
import type { AudioStream } from "../core/providers.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import { type AudioPeer, CALL_SAMPLE_RATE, type CallAudio } from "./call-audio.js";
import { type DeviceKind, type DeviceTools, deviceIdFrom, deviceName } from "./device-kind.js";
import { createPcm16Reader, eachLine, pcm16Bytes } from "./helper-process.js";
import type { SpeechPlayer } from "./hub.js";
import { createJpegSplitter, redact } from "./network-camera.js";
import { createResampler, floatToPcm16, pcm16ToMono } from "./pcm.js";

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
    microphone: programCommand.exactOptional(),
    /** Plays what it reads from its input, in the same form; started for each line Varys says. */
    speaker: programCommand.exactOptional(),
    /** Writes JPEG pictures to its output, one after the other. */
    camera: programCommand.exactOptional(),
    /** Samples a second, both ways; 16000 by default, all Varys needs to hear well. */
    sampleRate: z.number().int().min(8000).max(48_000).exactOptional(),
    /**
     * Whether the microphone is kept from hearing the speaker, by headphones or its own echo
     * cancelling. Otherwise Varys doesn't listen to it while it speaks through the speaker.
     */
    echoCancelling: z.boolean().exactOptional(),
  })
  .strict()
  .refine(
    (entry) =>
      entry.microphone !== undefined || entry.speaker !== undefined || entry.camera !== undefined,
    { message: "needs a microphone, speaker or camera program" },
  );

export type ProgramDeviceSettings = z.infer<typeof programDeviceEntry>;

export const DEFAULT_SAMPLE_RATE = 16_000;

/**
 * Splits a command into its program and arguments, at spaces, keeping what is in quotes
 * together; `\"` is a quote inside double quotes. Nothing else is special, so a Windows path
 * keeps its backslashes. Undefined when a quote isn't closed or there is no program.
 */
export function splitCommand(text: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote: '"' | "'" | undefined;
  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    if (quote === undefined) {
      if (/\s/.test(char)) {
        if (word !== undefined) words.push(word);
        word = undefined;
      } else if (char === '"' || char === "'") {
        quote = char;
        word ??= "";
      } else word = (word ?? "") + char;
    } else if (char === quote) quote = undefined;
    else if (quote === '"' && char === "\\" && text[at + 1] === '"') {
      word += '"';
      at += 1;
    } else word += char;
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) words.push(word);
  return words.length > 0 && words[0] !== "" ? words : undefined;
}

/** A command from config.json as its program and arguments. */
function commandOf(command: string | string[]): [string, ...string[]] {
  const words = typeof command === "string" ? splitCommand(command) : command;
  const [program, ...args] = words ?? [];
  if (program === undefined) throw new Error("no program to run");
  return [program, ...args];
}

/**
 * What to say about a program that couldn't start or stopped, from what it last wrote, with any
 * password or key in its arguments, such as a camera's address, left out.
 */
function failureOf(
  command: readonly string[],
  error: unknown,
  lastSaid: string | undefined,
): string {
  const program = command[0] ?? "";
  if (errorCode(error) === "ENOENT") return `${program} isn't installed, or isn't on the PATH`;
  const said = lastSaid ?? (error === undefined ? `${program} stopped` : errorMessage(error));
  return command.reduce((text, argument) => redact(text, argument), said);
}

const RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;
const STALL_MS = 20_000;
/** A program asked to stop gets this long before it is stopped for good. */
const KILL_MS = 2000;

/** Stops a program, for good if it doesn't stop by itself soon after being asked. */
function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_MS).unref();
}

interface Runner {
  /** What it is, for the log: "microphone". */
  what: string;
  command: [string, ...string[]];
  /** The program is starting, again or for the first time: what is half read is dropped. */
  onStart(): void;
  /** Each piece of what the program writes. */
  onOutput(chunk: Buffer): void;
  /** Whether it is sending: on with its first output, off when it stops. */
  onLive(live: boolean): void;
}

/**
 * Keeps a program running that writes what a device records, until closed. When it stops or
 * goes quiet, Varys says so once, starts it again, less often the longer it keeps failing, and
 * says when it is back. A program that isn't installed is said once and not tried again.
 */
function keepRunning(name: string, runner: Runner, tools: DeviceTools): () => void {
  const spawn = tools.spawn ?? spawnProcess;
  const retryMs = tools.retryMs ?? RETRY_MS;
  const stallMs = tools.stallMs ?? STALL_MS;
  const [program, ...args] = runner.command;
  let closed = false;
  let child: ChildProcess | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = retryMs;
  let everLive = false;
  let reported = false;
  let live = false;
  const setLive = (now: boolean) => {
    if (live === now) return;
    live = now;
    runner.onLive(now);
  };

  const start = () => {
    if (closed) return;
    let lastSaid: string | undefined;
    let stalled = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        stalled = true;
        if (child !== undefined) stop(child);
      }, stallMs);
    };
    const ended = (error?: unknown) => {
      clearTimeout(watchdog);
      child = undefined;
      if (closed) return;
      setLive(false);
      if (errorCode(error) === "ENOENT") {
        tools.log(
          `${name}: ${failureOf(runner.command, error, undefined)}; install it and start Varys again`,
        );
        return;
      }
      if (!reported) {
        const reason = stalled
          ? `nothing for ${Math.round(stallMs / 1000)} seconds`
          : failureOf(runner.command, error, lastSaid);
        tools.log(
          `${name}: ${everLive ? `lost its ${runner.what}` : `no ${runner.what}`} (${reason}); trying again`,
        );
        reported = true;
      }
      retry = setTimeout(start, delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    };
    runner.onStart();
    let started: ChildProcess;
    try {
      started = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      ended(error);
      return;
    }
    child = started;
    eachLine(started.stderr, (line) => {
      lastSaid = line;
    });
    started.stdout?.on("data", (chunk: Buffer) => {
      if (closed || child !== started) return;
      watch();
      if (!live) {
        delay = retryMs;
        if (!everLive) tools.log(`${name}: ${runner.what} on`);
        else if (reported) tools.log(`${name}: the ${runner.what} is back`);
        everLive = true;
        reported = false;
        setLive(true);
      }
      runner.onOutput(chunk);
    });
    let done = false;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      ended(error);
    };
    started.once("error", finish);
    started.once("close", () => finish());
    watch();
  };
  start();

  return () => {
    closed = true;
    clearTimeout(retry);
    if (child !== undefined) stop(child);
  };
}

/** A microphone that is only heard: what its program records goes to Varys as a call's audio. */
function createMicrophonePeer(sampleRate: number, echoCancelling: boolean) {
  const closeHandlers = new Set<() => void>();
  const toCall = createResampler(sampleRate, CALL_SAMPLE_RATE);
  let read = createPcm16Reader(1);
  let call: CallAudio | undefined;
  let closed = false;
  const peer: AudioPeer = {
    echoCancelling,
    start(audio) {
      call = audio;
    },
    onClose(handler) {
      closeHandlers.add(handler);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const handler of closeHandlers) handler();
    },
  };
  return {
    peer,
    /** A new recording starts: half a sample left from the last one would garble it. */
    restart() {
      read = createPcm16Reader(1);
    },
    hear(chunk: Buffer) {
      const [samples] = read(chunk) ?? [];
      if (closed || call === undefined || samples === undefined) return;
      call.heard(floatToPcm16(toCall(pcm16ToMono(samples, 1))));
    },
  };
}

function wasStopped(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * A speaker whose program plays one line: Varys starts it for each line, writes the line to it,
 * and the line has played when the program has finished. That way the speaker is free between
 * lines, as a Bluetooth speaker that sleeps or a Snapcast pipe wants.
 */
export function createProgramPlayer(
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
      void stopped.then(() => stop(child));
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
