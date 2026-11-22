import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { errorCode, errorMessage } from "../core/unknown.js";
import { type AudioPeer, CALL_SAMPLE_RATE, type CallAudio } from "./call-audio.js";
import type { DeviceTools } from "./device-kind.js";
import { createPcm16Reader, eachLine } from "./helper-process.js";
import { createResampler, floatToPcm16, pcm16ToMono } from "./pcm.js";
import { redact } from "./redact.js";

// Running the programs that record for a device: a program device's microphone or camera, or
// ffmpeg reading a network camera's microphone. Each is kept running, started again when it
// stops, and said to be gone once rather than at every try.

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
export function commandOf(command: string | string[]): [string, ...string[]] {
  const words = typeof command === "string" ? splitCommand(command) : command;
  const [program, ...args] = words ?? [];
  if (program === undefined) throw new Error("no program to run");
  return [program, ...args];
}

/**
 * What to say about a program that couldn't start or stopped, from what it last wrote, with any
 * password or key in its arguments, such as a camera's address, left out.
 */
export function failureOf(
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
export function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_MS).unref();
}

export interface Runner {
  /** What it is, for the log: "microphone". */
  what: string;
  command: [string, ...string[]];
  /** Takes what must stay out of the log from a line, beyond passwords in its arguments. */
  hide?: (text: string) => string;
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
export function keepRunning(name: string, runner: Runner, tools: DeviceTools): () => void {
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
          : (runner.hide ?? ((text: string) => text))(failureOf(runner.command, error, lastSaid));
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
export function createMicrophonePeer(sampleRate: number, echoCancelling: boolean) {
  const closeHandlers = new Set<() => void>();
  /** One resampler for each rate audio comes at, so pieces at one rate join smoothly. */
  const toCall = new Map<number, (input: Float32Array) => Float32Array>();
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
  /** Samples the microphone heard, interleaved when there are several channels. */
  const heard = (samples: Int16Array, channels: number, rate: number) => {
    if (closed || call === undefined) return;
    let resample = toCall.get(rate);
    if (resample === undefined) {
      resample = createResampler(rate, CALL_SAMPLE_RATE);
      toCall.set(rate, resample);
    }
    call.heard(floatToPcm16(resample(pcm16ToMono(samples, channels))));
  };
  return {
    peer,
    /** A new recording starts: half a sample left from the last one would garble it. */
    restart() {
      read = createPcm16Reader(1);
    },
    /** Raw PCM16 little-endian bytes, one channel at `sampleRate`, as a program writes them. */
    hear(chunk: Buffer) {
      const [samples] = read(chunk) ?? [];
      if (samples !== undefined) heard(samples, 1, sampleRate);
    },
    heard,
  };
}
