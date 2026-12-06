import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { z } from "zod";
import { errorMessage } from "../core/unknown.js";
import { createStreamReader, encodeBinaryMessage, encodeLine } from "./adapter-stream.js";
import { type Adapter, adapterSettings, findAdapter, secretValues } from "./adapters.js";
import { type DeviceKind, type DeviceTools, deviceIdFrom, deviceName } from "./device-kind.js";
import { createDeviceSession, type DeviceSession } from "./device-session.js";
import { eachLine, stopProcess } from "./helper-process.js";
import { DEVICE_PROTOCOL } from "./protocol.js";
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
const HELLO_MS = 10_000;
/** Messages it can't read before Varys starts it over. */
const MAX_BAD_MESSAGES = 20;
/** Lines of its own a program may put in the log a minute; the rest are left out. */
const LOG_LINES_A_MINUTE = 20;
/**
 * How long a program that came back must keep running before it counts as working again: one
 * that stops right after its hello, such as one whose port is taken, is tried less and less
 * often rather than every few seconds.
 */
const STEADY_MS = 30_000;

/** Leaves the device's secret settings out of a line. */
function hider(secrets: readonly string[]): (text: string) => string {
  return (text) => secrets.reduce((clean, secret) => clean.split(secret).join("***"), text);
}

/** A hello: the version a program speaks, or undefined when the message isn't one. */
function helloOf(message: unknown): { protocol: number } | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const { type, protocol } = message as { type?: unknown; protocol?: unknown };
  if (type !== "hello") return undefined;
  return { protocol: typeof protocol === "number" ? protocol : DEVICE_PROTOCOL };
}

/** Runs a device's adapter until closed. */
function runAdapter(
  entry: AdapterDeviceSettings,
  link: Parameters<DeviceKind["start"]>[1],
  tools: DeviceTools,
  deviceId: string,
): { close(): void } {
  const spawn = tools.spawn ?? spawnProcess;
  const name = entry.name;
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
  const nothing = { camera: false, microphone: false, speaker: false };
  let closed = false;
  let child: ChildProcess | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** The lines its programs put in the log this minute, kept across starts. */
  let logged = { minute: 0, lines: 0 };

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
      retry = setTimeout(() => void start(), retries.failed(errorMessage(error)));
      return;
    }
    if (closed) return;
    const hide = hider(secretValues(adapter.manifest, settings));
    const [program = "", ...args] = adapter.manifest.run;
    let running: ChildProcess;
    try {
      running = spawn(program === "node" ? process.execPath : program, args, {
        cwd: adapter.folder,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      retry = setTimeout(() => void start(), retries.failed(errorMessage(error)));
      return;
    }
    child = running;
    let session: DeviceSession | undefined;
    let lastSaid: string | undefined;
    let why: string | undefined;
    let bad = 0;
    let steady: ReturnType<typeof setTimeout> | undefined;

    const send = (bytes: Buffer) => {
      if (running.stdin?.writable === true) running.stdin.write(bytes);
    };
    const stop = (reason: string) => {
      why ??= reason;
      stopProcess(running);
    };
    const hello = setTimeout(
      () => stop("it didn't say hello within 10 seconds"),
      tools.helloMs ?? HELLO_MS,
    );
    const misread = (reason: string) => {
      bad += 1;
      if (bad === 1) tools.log(`${name}: its adapter ${reason}`);
      if (bad >= MAX_BAD_MESSAGES) stop("it kept writing messages Varys can't read");
    };

    running.stdin?.on("error", () => {});
    eachLine(running.stderr, (line) => {
      lastSaid = hide(line);
      const minute = Math.floor(Date.now() / 60_000);
      if (minute !== logged.minute) logged = { minute, lines: 0 };
      logged.lines += 1;
      if (logged.lines <= LOG_LINES_A_MINUTE) tools.log(`${name}: ${lastSaid}`);
    });
    const reader = createStreamReader({
      problem: misread,
      binary(bytes) {
        if (session === undefined) misread("sent a picture or sound before hello");
        else if (!session.binary(bytes)) misread("sent a binary message Varys can't read");
      },
      json(message) {
        if (session !== undefined) {
          if (!session.json(message)) misread(`sent a message Varys can't read`);
          return;
        }
        const said = helloOf(message);
        if (said === undefined) {
          misread("wrote something before its hello");
          return;
        }
        clearTimeout(hello);
        if (said.protocol > DEVICE_PROTOCOL) {
          send(
            encodeLine({
              type: "rejected",
              reason: "unsupported-protocol",
              protocol: DEVICE_PROTOCOL,
            }),
          );
          stop(`it speaks device protocol ${said.protocol}; update Varys`);
          return;
        }
        send(encodeLine({ type: "welcome", protocol: DEVICE_PROTOCOL, deviceId, name, settings }));
        session = createDeviceSession({
          sensor: link,
          name,
          log: (line) => tools.log(hide(line)),
          sendBinary: (bytes) => send(encodeBinaryMessage(bytes)),
          queuedBytes: () => running.stdin?.writableLength ?? 0,
        });
        if (!retries.everWorked) retries.working();
        else steady = setTimeout(() => retries.working(), STEADY_MS);
      },
    });
    running.stdout?.on("data", (chunk: Buffer) => {
      if (child === running) reader.push(chunk);
    });
    link.listen((message) => {
      if (child === running && session !== undefined) send(encodeLine(message));
    });

    let done = false;
    const ended = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(hello);
      clearTimeout(steady);
      session?.close();
      if (child === running) child = undefined;
      if (closed) return;
      link.status(nothing);
      const reason =
        why ??
        (error === undefined ? (lastSaid ?? `${program} stopped`) : hide(errorMessage(error)));
      retry = setTimeout(() => void start(), retries.failed(reason));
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
