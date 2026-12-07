import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { z } from "zod";
import { errorCode, errorMessage, isRecord } from "../core/unknown.js";
import { createStreamReader, encodeBinaryMessage, encodeLine } from "./adapter-stream.js";
import { type Adapter, adapterSettings, findAdapter, hiding, secretValues } from "./adapters.js";
import { isUnknownBinary, sensorBinaryMessage } from "./binary.js";
import { type DeviceKind, type DeviceTools, deviceIdFrom } from "./device-kind.js";
import {
  createDeviceSession,
  type DeviceSession,
  type DeviceSessionOptions,
} from "./device-session.js";
import { eachLine, stopProcess } from "./helper-process.js";
import { failureOf } from "./program-runner.js";
import {
  adapterHello,
  DEVICE_PROTOCOL,
  deviceName,
  isUnknownMessage,
  MAX_BAD_MESSAGES,
  type SensorServerMessage,
  sensorUpdateMessage,
} from "./protocol.js";
import { createRetries } from "./retries.js";

// A device that joins Varys through an adapter: a small program, in a folder of its own, that
// speaks the device protocol on its input and output (adapters.ts, adapter-stream.ts). It says
// hello, Varys answers with the device's settings, and from then on it is a device like a paired
// phone: it says what it has, sends pictures, sound and events, and plays what Varys says. Varys
// keeps it running, starting it again when it stops, less often the longer it keeps stopping.

/** One entry of `adapters` in config.json: its name, its adapter, and that adapter's settings. */
export const adapterDeviceEntry = z
  .object({
    name: deviceName,
    /** The adapter's name, in ~/.varys/adapters or among those Varys ships, or its folder. */
    adapter: z.string().min(1).max(1024),
  })
  .catchall(z.unknown());

export type AdapterDeviceSettings = z.infer<typeof adapterDeviceEntry>;

/** How long a program gets to say hello once started. */
export const HELLO_MS = 10_000;
/** Lines of its own a program may put in the log a minute; the rest are left out. */
const LOG_LINES_A_MINUTE = 20;
/**
 * How long a program that came back must keep running before it counts as working again: one
 * that stops right after its hello, such as one whose port is taken, is tried less and less
 * often rather than every few seconds.
 */
const STEADY_MS = 30_000;

/** Starts an adapter's program in its folder. `node` is the Node that runs Varys. */
export function startProgram(adapter: Adapter, spawn: typeof spawnProcess = spawnProcess) {
  const [program = "", ...args] = adapter.manifest.run;
  return spawn(program === "node" ? process.execPath : program, args, {
    cwd: adapter.folder,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

export interface TalkOptions {
  /** The device, as the welcome names it, and its settings. */
  deviceId: string;
  name: string;
  settings: Record<string, unknown>;
  /** Where what it sends goes once welcomed. */
  sensor: DeviceSessionOptions["sensor"];
  /** A line for the log, with the device's secrets left out. */
  log(line: string): void;
  helloMs: number;
  /** It said hello in a protocol this Varys speaks, and was welcomed. */
  welcomed(protocol: number): void;
  /** It wrote something Varys can't read: "wrote a line that isn't JSON". */
  misread(reason: string): void;
  /** It sent a kind of message this Varys doesn't know, which is skipped. */
  skipped?(kind: string): void;
  /** Varys stops it, saying why: "it didn't say hello within 10 seconds". */
  stop(reason: string): void;
}

export interface Talk {
  /** Sends it what Varys asks of the device, such as a photo, once it is welcomed. */
  send(message: SensorServerMessage): void;
  /** It stopped: its wait for hello and its session end. */
  end(): void;
}

const secondsOf = (ms: number) => `${ms / 1000} second${ms === 1000 ? "" : "s"}`;

/** What a zod error says first, as "where: what". */
function firstIssue(error: { issues: readonly { path: PropertyKey[]; message: string }[] }) {
  const issue = error.issues[0];
  return `${issue?.path.join(".") || "it"}: ${issue?.message ?? "wrong"}`;
}

/** Why Varys can't take a JSON message a device sent once welcomed, for whoever wrote it. */
function unreadable(message: unknown): string {
  const type = isRecord(message) && typeof message.type === "string" ? message.type : undefined;
  const what = type === undefined ? "a message without a type" : `a ${type} message`;
  const parsed = sensorUpdateMessage.safeParse(message);
  if (parsed.success) return `sent ${what}, which Varys doesn't take from an adapter`;
  return `sent ${what} Varys can't read (${firstIssue(parsed.error)})`;
}

/**
 * Talks with an adapter's running program as Varys does: waits for its hello, welcomes it with
 * its device's settings, then hands what it sends to a device session, as a phone's messages
 * are. A device Varys runs and `varys adapters check` both talk through this, so the check
 * reads a program exactly as Varys will.
 */
export function talkWith(program: ChildProcess, options: TalkOptions): Talk {
  const { name } = options;
  let session: DeviceSession | undefined;
  let ended = false;
  let bad = 0;
  const write = (bytes: Buffer) => {
    if (program.stdin?.writable === true) program.stdin.write(bytes);
  };
  const say = (message: SensorServerMessage) => write(encodeLine(message));
  const hello = setTimeout(
    () => options.stop(`it didn't say hello within ${secondsOf(options.helloMs)}`),
    options.helloMs,
  );
  const misread = (reason: string) => {
    bad += 1;
    options.misread(reason);
    if (bad === MAX_BAD_MESSAGES) options.stop("it kept writing messages Varys can't read");
  };

  const welcome = (message: unknown) => {
    const said = adapterHello.safeParse(message);
    if (!said.success) {
      const wrongHello = isRecord(message) && message.type === "hello";
      misread(
        wrongHello
          ? `said hello wrong (${firstIssue(said.error)})`
          : "wrote something before its hello",
      );
      return;
    }
    clearTimeout(hello);
    const protocol = said.data.protocol ?? DEVICE_PROTOCOL;
    if (protocol > DEVICE_PROTOCOL) {
      say({ type: "rejected", reason: "unsupported-protocol", protocol: DEVICE_PROTOCOL });
      options.stop(`it speaks device protocol ${protocol}; update Varys`);
      return;
    }
    const { deviceId, settings } = options;
    say({ type: "welcome", protocol: DEVICE_PROTOCOL, deviceId, name, settings });
    session = createDeviceSession({
      sensor: options.sensor,
      name,
      log: options.log,
      sendBinary: (bytes) => write(encodeBinaryMessage(bytes)),
      queuedBytes: () => program.stdin?.writableLength ?? 0,
    });
    options.welcomed(protocol);
  };

  const reader = createStreamReader({
    problem: misread,
    binary(bytes) {
      if (session === undefined) misread("sent a picture or sound before its hello");
      else if (isUnknownBinary(bytes)) options.skipped?.(`binary kind ${bytes[0]}`);
      else if (!session.binary(bytes)) {
        misread(
          sensorBinaryMessage.safeParse(bytes).success
            ? "sent sound before its audio message"
            : "sent a binary message that isn't a JPEG picture, sound or photo",
        );
      }
    },
    json(message) {
      if (session === undefined) welcome(message);
      else if (isUnknownMessage(message)) options.skipped?.((message as { type: string }).type);
      else if (!session.json(message)) misread(unreadable(message));
    },
  });
  program.stdout?.on("data", (chunk: Buffer) => {
    if (!ended) reader.push(chunk);
  });

  return {
    send(message) {
      if (session !== undefined && !ended) say(message);
    },
    end() {
      ended = true;
      clearTimeout(hello);
      session?.close();
    },
  };
}

/** Runs a device's adapter until closed, starting it again when it stops. */
function runAdapter(
  entry: AdapterDeviceSettings,
  link: Parameters<DeviceKind["start"]>[1],
  tools: DeviceTools,
  deviceId: string,
): { close(): void } {
  const { name } = entry;
  const retries = createRetries({
    name,
    words: {
      on: "adapter on",
      back: "the adapter is back",
      lost: "lost its adapter",
      never: "its adapter didn't start",
    },
    log: tools.log,
    retryMs: tools.retryMs,
  });
  let closed = false;
  let child: ChildProcess | undefined;
  /** How Varys talks with the program running now. */
  let talk: Talk | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** The lines its programs put in the log this minute, kept across starts. */
  let logged = { minute: 0, lines: 0 };
  const tryAgain = (reason: string) => {
    retry = setTimeout(() => void start(), retries.failed(reason));
  };
  link.listen((message) => talk?.send(message));

  const start = async () => {
    if (closed) return;
    let adapter: Adapter;
    let settings: Record<string, unknown>;
    try {
      adapter = await findAdapter(entry.adapter, tools.adapterFolders ?? []);
      settings = adapterSettings(adapter.manifest, entry);
    } catch (error) {
      // Tried again now and then, so an adapter put in its folder after the device was added
      // is found without a restart.
      tryAgain(errorMessage(error));
      return;
    }
    if (closed) return;
    const hide = hiding(secretValues(adapter.manifest, settings));
    let running: ChildProcess;
    try {
      running = startProgram(adapter, tools.spawn);
    } catch (error) {
      tryAgain(hide(errorMessage(error)));
      return;
    }
    child = running;
    let lastSaid: string | undefined;
    let why: string | undefined;
    let misreads = 0;
    let steady: ReturnType<typeof setTimeout> | undefined;

    running.stdin?.on("error", () => {});
    eachLine(running.stderr, (line) => {
      lastSaid = hide(line);
      const minute = Math.floor(Date.now() / 60_000);
      if (minute !== logged.minute) logged = { minute, lines: 0 };
      logged.lines += 1;
      if (logged.lines <= LOG_LINES_A_MINUTE) tools.log(`${name}: ${lastSaid}`);
    });
    const talking = talkWith(running, {
      deviceId,
      name,
      settings,
      sensor: link,
      log: (line) => tools.log(hide(line)),
      helloMs: tools.helloMs ?? HELLO_MS,
      welcomed() {
        if (!retries.everWorked) retries.working();
        else steady = setTimeout(() => retries.working(), STEADY_MS);
      },
      misread(reason) {
        misreads += 1;
        if (misreads === 1) tools.log(`${name}: its adapter ${hide(reason)}`);
      },
      stop(reason) {
        why ??= reason;
        stopProcess(running);
      },
    });
    talk = talking;

    let done = false;
    const ended = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(steady);
      talking.end();
      if (child === running) {
        child = undefined;
        talk = undefined;
      }
      if (closed) return;
      link.status({ camera: false, microphone: false, speaker: false });
      // Trying again won't install it, so that is said once and left, as for a program device.
      if (errorCode(error) === "ENOENT") {
        const missing = failureOf(adapter.manifest.run, error, undefined);
        tools.log(`${name}: ${missing}; install it and start Varys again`);
        return;
      }
      const stopped = `${adapter.manifest.run[0]} stopped`;
      tryAgain(why ?? (error === undefined ? (lastSaid ?? stopped) : hide(errorMessage(error))));
    };
    running.once("error", ended);
    running.once("close", () => ended());
  };
  void start();

  return {
    close() {
      closed = true;
      clearTimeout(retry);
      if (child !== undefined) {
        child.stdin?.end();
        stopProcess(child);
      }
    },
  };
}

/** A device joined through an adapter program: `adapters` in config.json. */
export const adapterDeviceKind: DeviceKind<AdapterDeviceSettings> = {
  key: "adapters",
  noun: "adapter",
  example: 'varys devices add adapter "Front door" --adapter webhook --token <a long random key>',
  entry: adapterDeviceEntry,
  deviceId: (entry) => deviceIdFrom("adapter", entry.name),
  start: (entry, link, tools) =>
    runAdapter(entry, link, tools, deviceIdFrom("adapter", entry.name)),
};
