import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defined } from "../core/defined.js";
import { errorMessage, isRecord } from "../core/unknown.js";
import {
  type AudioPeer,
  CALL_SAMPLE_RATE,
  type CallAudio,
  type LocalAudioDevice,
  type LocalAudioRoute,
  type LocalAudioRoutes,
} from "./call-audio.js";
import {
  createPcm16Reader,
  createRestarts,
  eachLine,
  parseDevicesLine,
  pcm16Bytes,
  RESTART_MS,
} from "./helper-process.js";
import { cleanDeviceName } from "./protocol.js";
import { startSpeechPacer } from "./speech-pacer.js";

// The computer's own microphone and speaker on Linux and Windows, without a browser tab, so a
// box with no screen can run Varys. On Linux Varys records and plays with the sound system's
// own tools: PulseAudio's or PipeWire's (parec and pacat), with their echo cancelling when it
// loads, or else plain ALSA (arecord and aplay). On Windows it uses a small helper that the
// C# compiler built into Windows makes once, as the Mac's helper is made with Swift.

const run = promisify(execFile);

/** The device Varys adds for it, next to "This computer" (the console page). */
export const COMPUTER_AUDIO_DEVICE_ID = "computer-audio";
export const COMPUTER_AUDIO_NAME = "Computer speakers and mic";

/** The Windows helper's exit code when it can't open the microphone or speaker. */
const EXIT_NO_DEVICE = 2;

/** PulseAudio's names for the echo cancelled microphone and speaker Varys adds while it runs. */
export const ECHO_SOURCE = "varys_mic";
export const ECHO_SINK = "varys_speaker";

/** `computerAudio` in config.json. */
export interface ComputerAudioSettings {
  /** The sound system's name for the microphone to use; its default one when unset. */
  microphone?: string | undefined;
  /** The sound system's name for the speaker to use; its default one when unset. */
  speaker?: string | undefined;
  /**
   * The microphone doesn't hear the speaker: headphones, or a speakerphone that cancels echo
   * itself. Varys then keeps listening while it talks, so the user can talk over it.
   */
  noEcho?: boolean | undefined;
}

/** One way to record and play on this computer. */
export interface AudioBackend {
  /** How the log names it, e.g. "PulseAudio with echo cancelling". */
  label: string;
  /** Whether the microphone hears Varys's own voice; false makes Varys deaf while it talks. */
  echoCancelling: boolean;
  /**
   * Starts recording (48 kHz mono PCM16 on its stdout) and playing (the same on its stdin).
   * One process may do both.
   */
  start(): { recorder: ChildProcess; player: ChildProcess };
  /** Undoes what setting it up changed, such as loading an echo canceller. */
  close?(): Promise<void>;
  /**
   * Before starting again after a stop: sets up again what the sound system lost, such as an
   * echo canceller it dropped when it restarted. Fails when it can't, so nothing starts on
   * devices that aren't the ones Varys means.
   */
  recover?(): Promise<void>;
  /** The computer's microphones and speakers, when the sound system can say. */
  devices?(): Promise<LocalAudioDevice[]>;
  /** Records and plays these devices from the next `start`, by the sound system's names. */
  reroute?(route: LocalAudioRoute): Promise<void>;
}

/** How often the computer's microphones and speakers are looked at again. */
const DEVICES_MS = 10_000;

/** How often audio that keeps stopping is tried again, once quick tries didn't help. */
const SLOW_RESTART_MS = 60_000;

/** A peer that says whether its microphone hears its own speaker; see `AudioPeer`. */
export type ComputerAudioPeer = AudioPeer & { readonly echoCancelling: boolean };

export interface ComputerAudioOptions {
  backend: AudioBackend;
  log: (line: string) => void;
  now?: () => number;
  /** How often the devices are looked at again; for tests. */
  devicesMs?: number;
}

/** Lines the sound tools print that say nothing new: Varys pausing between sentences. */
const routine = /^(ready|underrun!!!|overrun!!!)/;

/**
 * The computer's microphone and speaker as one audio connection, like a phone's call. Varys's
 * speech is sent in real time while there is any, and what the microphone hears comes back as
 * it is recorded. Recording or playing that stops is started again; audio that keeps stopping
 * is tried again once a minute, as a sound system that restarted or a microphone plugged back
 * in can bring it back.
 */
export function createComputerAudioPeer(options: ComputerAudioOptions): ComputerAudioPeer {
  const { backend, log } = options;
  // Only time passing is measured, so a clock that never goes back.
  const now = options.now ?? (() => performance.now());
  const closeHandlers = new Set<() => void>();
  let audio: CallAudio | undefined;
  let running: { recorder: ChildProcess; player: ChildProcess } | undefined;
  let closed = false;
  const restarts = createRestarts(now);
  let startedAt = 0;
  let stopPacer: (() => void) | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  /** A start again waiting for the backend to recover, until a reroute or closing calls it off. */
  let recovering: object | undefined;
  /** Whether it said it keeps stopping, until it is heard again. */
  let slow = false;
  /** Why it last couldn't recover, said once until it changes or audio is heard again. */
  let unrecovered: string | undefined;
  /** The computer's microphones and speakers, as the sound system last said. */
  let devices: LocalAudioDevice[] = [];
  const deviceListeners = new Set<() => void>();
  let lookAgain: ReturnType<typeof setInterval> | undefined;
  let route: LocalAudioRoute = {};
  /** Moving to other devices: one at a time, the latest wins. */
  let moving = Promise.resolve();

  const stopProcesses = () => {
    const current = running;
    running = undefined;
    stopPacer?.();
    current?.recorder.kill();
    if (current?.player !== current?.recorder) current?.player.kill();
  };

  const cancelRestart = () => {
    clearTimeout(restart);
    recovering = undefined;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    cancelRestart();
    clearInterval(lookAgain);
    stopProcesses();
    void backend.close?.().catch(() => {});
    for (const handler of closeHandlers) handler();
  };

  const launch = () => {
    if (closed || audio === undefined) return;
    const call = audio;
    let processes: { recorder: ChildProcess; player: ChildProcess };
    try {
      processes = backend.start();
    } catch (error) {
      log(`Computer audio could not start: ${errorMessage(error)}`);
      close();
      return;
    }
    running = processes;
    const { recorder, player } = processes;
    startedAt = now();
    const restarted = restarts.afterStop;
    let ended = false;

    const read = createPcm16Reader(1);
    let heard = false;
    recorder.stdout?.on("data", (chunk: Buffer) => {
      if (running?.recorder !== recorder) return;
      if (!heard && restarted) log("Computer audio is back");
      if (!heard) {
        slow = false;
        unrecovered = undefined;
      }
      heard = true;
      const [samples] = read(chunk) ?? [];
      if (samples !== undefined) call.heard(samples);
    });
    for (const child of new Set([recorder, player])) {
      eachLine(child.stderr, (line) => {
        if (!routine.test(line)) log(`Computer audio: ${line}`);
      });
    }
    player.stdin?.on("error", () => {});

    // Speech goes to the player in real time; in pauses it is sent nothing.
    stopPacer = startSpeechPacer({
      call,
      now,
      send: (samples) => {
        const stdin = player.stdin;
        if (stdin === null || stdin.destroyed) return;
        // A player that stopped taking audio would make it pile up here; drop it instead.
        if (stdin.writableNeedDrain) return;
        stdin.write(pcm16Bytes(samples));
      },
    });

    const exited = (code: number | null) => {
      if (ended) return;
      ended = true;
      if (running?.recorder !== recorder) return;
      stopProcesses();
      if (closed) return;
      if (code === EXIT_NO_DEVICE) {
        log("Computer audio is off: the microphone or speaker could not be opened");
        close();
        return;
      }
      again(startedAt);
    };
    for (const child of new Set([recorder, player])) {
      child.on("exit", (code) => exited(code));
      child.on("error", (error) => {
        log(`Computer audio could not run: ${error.message}`);
        exited(null);
      });
    }
  };

  /** After a run that started at `startedAt` stopped: starts again soon, or in a minute. */
  const again = (startedAt: number) => {
    let delay = RESTART_MS;
    if (!restarts.tryAgain(startedAt)) {
      if (!slow) log("Computer audio keeps stopping; trying again every minute");
      slow = true;
      delay = SLOW_RESTART_MS;
    }
    restart = setTimeout(relaunch, delay);
    restart.unref?.();
  };

  const relaunch = () => {
    if (backend.recover === undefined) {
      launch();
      return;
    }
    const mine = {};
    recovering = mine;
    const startedAt = now();
    backend.recover().then(
      () => {
        if (recovering !== mine) return;
        recovering = undefined;
        launch();
      },
      (error: unknown) => {
        if (recovering !== mine || closed) return;
        recovering = undefined;
        const why = errorMessage(error);
        if (why !== unrecovered) log(`Computer audio: ${why}`);
        unrecovered = why;
        again(startedAt);
      },
    );
  };

  const lookAtDevices = async () => {
    const listed = await backend.devices?.().catch(() => undefined);
    if (listed === undefined || closed) return;
    const before = JSON.stringify(devices);
    devices = listed;
    if (JSON.stringify(listed) !== before) for (const listener of deviceListeners) listener();
  };

  const routes: LocalAudioRoutes | undefined =
    backend.devices === undefined || backend.reroute === undefined
      ? undefined
      : {
          devices: () => devices,
          onDevices(listener) {
            deviceListeners.add(listener);
            return () => deviceListeners.delete(listener);
          },
          use(next) {
            if (next.microphone === route.microphone && next.speaker === route.speaker) return;
            route = { ...next };
            const wanted = route;
            moving = moving.then(async () => {
              if (closed || wanted !== route) return;
              const name = (id: string | undefined, role: string) =>
                id === undefined
                  ? `the default ${role}`
                  : (devices.find((device) => device.uid === id)?.name ?? id);
              log(
                `Computer audio now uses ${name(wanted.microphone, "microphone")} and ${name(wanted.speaker, "speaker")}`,
              );
              const wasRunning = running !== undefined;
              stopProcesses();
              cancelRestart();
              await backend.reroute?.(wanted).catch((error: unknown) => {
                log(`Computer audio couldn't switch devices: ${errorMessage(error)}`);
              });
              if (wasRunning || audio !== undefined) launch();
            });
          },
        };

  return {
    echoCancelling: backend.echoCancelling,
    ...defined({ routes }),
    start(callAudio) {
      audio = callAudio;
      launch();
      if (routes !== undefined) {
        void lookAtDevices();
        lookAgain = setInterval(() => void lookAtDevices(), options.devicesMs ?? DEVICES_MS);
        lookAgain.unref?.();
      }
    },
    onClose(handler) {
      closeHandlers.add(handler);
    },
    close,
  };
}

type Run = (command: string, args: string[]) => Promise<{ stdout: string }>;
type Spawn = (command: string, args: string[]) => ChildProcess;

export interface BackendDeps {
  run?: Run;
  spawn?: Spawn;
  /**
   * Runs `undo` as Varys exits, should it stop without closing the audio. Returns a function
   * that calls it off, once the audio closed and undid it itself.
   */
  atExit?: (undo: () => void) => () => void;
}

const defaultRun: Run = (command, args) => run(command, args, { timeout: 5000 });
const defaultSpawn: Spawn = (command, args) =>
  spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
const defaultAtExit = (undo: () => void) => {
  process.once("exit", undo);
  return () => {
    process.off("exit", undo);
  };
};

async function works(command: Run, name: string, args: string[]): Promise<boolean> {
  try {
    await command(name, args);
    return true;
  } catch {
    return false;
  }
}

/** Module indexes of echo cancellers an earlier Varys loaded and didn't unload. */
export function leftoverEchoCancellers(modules: string): string[] {
  return modules
    .split("\n")
    .map((line) => /^(\d+)\s+module-echo-cancel\s.*\bsource_name=varys_mic\b/.exec(line)?.[1])
    .filter((index): index is string => index !== undefined);
}

/**
 * PulseAudio, or PipeWire through its PulseAudio service: most Linux desktops, and boxes set up
 * like them. Varys loads the sound system's echo canceller (the same WebRTC one browsers use)
 * and records and plays through it, so it doesn't hear itself. Without it, Varys records and
 * plays the default devices, or the ones in the settings. Undefined when there is no PulseAudio
 * service or no parec and pacat.
 */
export async function pulseBackend(
  settings: ComputerAudioSettings,
  deps: BackendDeps = {},
): Promise<AudioBackend | undefined> {
  const command = deps.run ?? defaultRun;
  const start = deps.spawn ?? defaultSpawn;
  if (!(await works(command, "pactl", ["info"]))) return undefined;
  if (!(await works(command, "pacat", ["--version"]))) return undefined;
  // A Varys that stopped without cleaning up left its echo canceller loaded.
  const loaded = await command("pactl", ["list", "short", "modules"]).catch(() => ({ stdout: "" }));
  for (const index of leftoverEchoCancellers(loaded.stdout)) {
    await command("pactl", ["unload-module", index]).catch(() => {});
  }

  let microphone = settings.microphone;
  let speaker = settings.speaker;
  /** The devices the echo canceller is loaded on, or the default ones. */
  let masters: LocalAudioRoute = {};
  let module: string | undefined;
  /** Loading and unloading the echo canceller, one change at a time. */
  let changing = Promise.resolve();
  const inTurn = (change: () => Promise<void>): Promise<void> => {
    const next = changing.then(change);
    changing = next.catch(() => {});
    return next;
  };
  /** Calls off unloading the echo canceller as Varys exits, once closing did it. */
  let keepAtExit = () => {};
  /** Loads the echo canceller on these devices, or the default ones; whether it loaded. */
  const loadEchoCanceller = async (masters: LocalAudioRoute): Promise<boolean> => {
    const base = [
      "load-module",
      "module-echo-cancel",
      "aec_method=webrtc",
      `source_name=${ECHO_SOURCE}`,
      `sink_name=${ECHO_SINK}`,
      ...(masters.microphone === undefined ? [] : [`source_master=${masters.microphone}`]),
      ...(masters.speaker === undefined ? [] : [`sink_master=${masters.speaker}`]),
    ];
    const named = [
      ...base,
      `source_properties="device.description='Varys microphone'"`,
      `sink_properties="device.description='Varys speaker'"`,
    ];
    // Names in the sound settings are a nicety; an older sound system may only take the rest.
    for (const args of [named, base]) {
      const index = (await command("pactl", args).catch(() => ({ stdout: "" }))).stdout.trim();
      if (!/^\d+$/.test(index)) continue;
      module = index;
      const unload = index;
      keepAtExit = (deps.atExit ?? defaultAtExit)(() => {
        try {
          execFileSync("pactl", ["unload-module", unload], { timeout: 2000, stdio: "ignore" });
        } catch {
          // Gone already, or the sound service stopped first.
        }
      });
      return true;
    }
    return false;
  };
  const unloadEchoCanceller = async () => {
    if (module === undefined) return;
    const loadedModule = module;
    module = undefined;
    // Unloaded now: at exit it would be unloaded twice, or its number could name another one.
    keepAtExit();
    await command("pactl", ["unload-module", loadedModule]).catch(() => {});
  };
  /** Records and plays these devices, through the echo canceller when it loads. */
  const useDevices = async (wanted: LocalAudioRoute) => {
    masters = wanted;
    if (settings.noEcho !== true && (await loadEchoCanceller(wanted))) {
      microphone = ECHO_SOURCE;
      speaker = ECHO_SINK;
      return;
    }
    microphone = wanted.microphone;
    speaker = wanted.speaker;
  };
  await useDevices({ microphone: settings.microphone, speaker: settings.speaker });
  const cancelsEcho = module !== undefined;

  const format = (device: string | undefined) => [
    "--format=s16le",
    `--rate=${CALL_SAMPLE_RATE}`,
    "--channels=1",
    "--client-name=Varys",
    ...(device === undefined ? [] : [`--device=${device}`]),
  ];
  let unloaded = false;
  return {
    label: cancelsEcho ? "PulseAudio with echo cancelling" : "PulseAudio",
    echoCancelling: cancelsEcho || settings.noEcho === true,
    start: () => ({
      // Small pieces from the microphone, so speech reaches Varys without delay.
      recorder: start("parec", [...format(microphone), "--latency-msec=20"]),
      player: start("pacat", [...format(speaker), "--latency-msec=60"]),
    }),
    async devices() {
      const [sources, sinks] = await Promise.all([
        pulseDevices(command, "sources"),
        pulseDevices(command, "sinks"),
      ]);
      return [
        ...sources.map((device) => ({ ...device, input: true, output: false })),
        ...sinks.map((device) => ({ ...device, input: false, output: true })),
      ];
    },
    reroute: (route) =>
      inTurn(async () => {
        if (unloaded) return;
        await unloadEchoCanceller();
        // A device picked in Varys, else the one config.json names, else the default.
        await useDevices({
          microphone: route.microphone ?? settings.microphone,
          speaker: route.speaker ?? settings.speaker,
        });
      }),
    // A sound system that restarts forgets the echo canceller, and with it the devices Varys
    // records and plays: it is loaded again before starting again.
    recover: () =>
      inTurn(async () => {
        if (unloaded || microphone !== ECHO_SOURCE) return;
        const sources = await command("pactl", ["list", "short", "sources"]).catch(() => {
          throw new Error("the sound system isn't answering; trying again");
        });
        const names = sources.stdout.split("\n").map((line) => line.trim().split(/\s+/)[1]);
        if (names.includes(ECHO_SOURCE)) return;
        // Its number is gone with it, and may name another module later.
        keepAtExit();
        keepAtExit = () => {};
        module = undefined;
        // Without it the microphone would hear Varys, so nothing starts until it loads.
        if (!(await loadEchoCanceller(masters))) {
          throw new Error("the echo canceller couldn't be loaded again; trying again");
        }
      }),
    async close() {
      if (unloaded) return;
      unloaded = true;
      await inTurn(unloadEchoCanceller);
    },
  };
}

/** The sound system's own names for Varys's echo cancelled devices and for what a sink plays. */
function ownOrMonitor(name: string): boolean {
  return name === ECHO_SOURCE || name === ECHO_SINK || name.endsWith(".monitor");
}

/**
 * The microphones or speakers PulseAudio or PipeWire has, by name and description, from
 * `pactl -f json list` or else its plain English listing. What a speaker plays, which it also
 * lists as a source, and Varys's own echo cancelled devices are left out.
 */
export async function pulseDevices(
  command: Run,
  kind: "sources" | "sinks",
): Promise<{ uid: string; name: string }[]> {
  const found: { uid: string; name: string }[] = [];
  const add = (uid: unknown, description: unknown) => {
    if (typeof uid !== "string" || uid === "" || ownOrMonitor(uid)) return;
    const name = cleanDeviceName(typeof description === "string" ? description : uid);
    if (name !== undefined && !found.some((device) => device.uid === uid)) {
      found.push({ uid, name });
    }
  };
  const json = await command("pactl", ["-f", "json", "list", kind]).catch(() => undefined);
  let parsed: unknown;
  try {
    parsed = json === undefined ? undefined : JSON.parse(json.stdout);
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed)) {
    for (const entry of parsed) if (isRecord(entry)) add(entry.name, entry.description);
    return found;
  }
  // Older pactl: its listing in English, a block per device with "Name:" and "Description:".
  const plain = await command("env", ["LC_ALL=C", "pactl", "list", kind]).catch(() => ({
    stdout: "",
  }));
  let uid: string | undefined;
  for (const line of plain.stdout.split("\n")) {
    const name = /^\s+Name: (.+)$/.exec(line)?.[1];
    if (name !== undefined) uid = name.trim();
    const description = /^\s+Description: (.+)$/.exec(line)?.[1];
    if (description !== undefined && uid !== undefined) {
      add(uid, description.trim());
      uid = undefined;
    }
  }
  return found;
}

/**
 * Plain ALSA, for a box without a sound service, such as a Raspberry Pi set up without a
 * desktop. It has no echo cancelling of its own. Undefined without arecord and aplay.
 */
export async function alsaBackend(
  settings: ComputerAudioSettings,
  deps: BackendDeps = {},
): Promise<AudioBackend | undefined> {
  const command = deps.run ?? defaultRun;
  const start = deps.spawn ?? defaultSpawn;
  if (!(await works(command, "arecord", ["--version"]))) return undefined;
  if (!(await works(command, "aplay", ["--version"]))) return undefined;
  const format = (device: string | undefined) => [
    "-q",
    "-t",
    "raw",
    "-f",
    "S16_LE",
    "-r",
    String(CALL_SAMPLE_RATE),
    "-c",
    "1",
    ...(device === undefined ? [] : ["-D", device]),
  ];
  return {
    label: "ALSA",
    echoCancelling: settings.noEcho === true,
    start: () => ({
      recorder: start("arecord", [...format(settings.microphone), "--period-time=20000"]),
      player: start("aplay", [...format(settings.speaker), "--buffer-time=200000"]),
    }),
  };
}

function windowsSourcePath(): string {
  return fileURLToPath(new URL("../../native/windows-audio.cs", import.meta.url));
}

/** The C# compiler that ships with Windows, as part of .NET Framework 4. */
function findWindowsCompiler(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const windows = env.SystemRoot ?? env.windir ?? env.WINDIR ?? "C:\\Windows";
  for (const folder of ["Framework64", "Framework"]) {
    const path = join(windows, "Microsoft.NET", folder, "v4.0.30319", "csc.exe");
    if (existsSync(path)) return path;
  }
  return undefined;
}

/**
 * Builds the Windows helper with the C# compiler built into Windows the first time, and again
 * whenever its source changes. Nothing is downloaded and nothing needs signing. Returns its
 * path, or why it can't.
 */
async function buildWindowsAudio(
  binDir: string,
  log: (line: string) => void,
  compiler = findWindowsCompiler(),
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const source = await readFile(windowsSourcePath());
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const path = join(binDir, `varys-audio-${hash}.exe`);
  if (existsSync(path)) return { ok: true, path };
  if (compiler === undefined) {
    return { ok: false, reason: "the C# compiler that comes with .NET Framework 4 is missing" };
  }
  log("building the Windows audio helper (once, a few seconds)…");
  await mkdir(binDir, { recursive: true });
  const building = join(binDir, `varys-audio-${hash}.building.exe`);
  try {
    await run(
      compiler,
      ["/nologo", "/optimize+", "/target:exe", `/out:${building}`, windowsSourcePath()],
      { timeout: 120_000, windowsHide: true },
    );
    await rename(building, path);
    return { ok: true, path };
  } catch (error) {
    await rm(building, { force: true });
    const detail =
      (error as { stdout?: string }).stdout?.trim() ||
      (error as { stderr?: string }).stderr?.trim() ||
      errorMessage(error);
    return { ok: false, reason: `building it failed: ${detail.split("\n").slice(0, 5).join(" ")}` };
  }
}

/** Windows, through its helper. It has no echo cancelling of its own yet. */
export async function windowsBackend(
  settings: ComputerAudioSettings,
  binDir: string,
  log: (line: string) => void,
  deps: BackendDeps = {},
): Promise<AudioBackend | { reason: string }> {
  const built = await buildWindowsAudio(binDir, log);
  if (!built.ok) return { reason: built.reason };
  const start = deps.spawn ?? defaultSpawn;
  const command = deps.run ?? defaultRun;
  // A device picked in Varys, else the one config.json names, else Windows' default.
  let route: LocalAudioRoute = {};
  const args = () => {
    const microphone = route.microphone ?? settings.microphone;
    const speaker = route.speaker ?? settings.speaker;
    return [
      ...(microphone === undefined ? [] : ["--microphone", microphone]),
      ...(speaker === undefined ? [] : ["--speaker", speaker]),
    ];
  };
  return {
    label: "Windows audio",
    echoCancelling: settings.noEcho === true,
    start() {
      const helper = start(built.path, args());
      return { recorder: helper, player: helper };
    },
    async devices() {
      const listed = await command(built.path, ["--list"]).catch(() => ({ stdout: "" }));
      for (const line of listed.stdout.split("\n")) {
        const devices = parseDevicesLine(line.trim());
        if (devices !== undefined) return devices;
      }
      return [];
    },
    async reroute(next) {
      route = { ...next };
    },
  };
}

export interface StartComputerAudioOptions {
  binDir: string;
  settings: ComputerAudioSettings;
  log: (line: string) => void;
  platform?: NodeJS.Platform;
}

/**
 * Finds how this computer records and plays and returns its audio connection, or undefined,
 * after saying why, when it can't; Varys then hears and speaks through the console page.
 */
export async function startComputerAudio(
  options: StartComputerAudioOptions,
): Promise<ComputerAudioPeer | undefined> {
  const { settings, log } = options;
  const platform = options.platform ?? process.platform;
  const off = (why: string) =>
    log(`Computer audio is off (${why}); using the console page in the browser instead`);
  try {
    let backend: AudioBackend | undefined;
    if (platform === "win32") {
      const found = await windowsBackend(settings, options.binDir, log);
      if ("reason" in found) {
        off(found.reason);
        return undefined;
      }
      backend = found;
    } else {
      backend = (await pulseBackend(settings)) ?? (await alsaBackend(settings));
      if (backend === undefined) {
        off(
          "found neither PulseAudio, PipeWire nor ALSA's tools; install pulseaudio-utils or alsa-utils",
        );
        return undefined;
      }
    }
    log(
      backend.echoCancelling
        ? `Computer audio: ${backend.label}`
        : `Computer audio: ${backend.label}, without echo cancelling, so Varys doesn't listen while ` +
            'it talks; with headphones, "computerAudio": { "noEcho": true } lets you talk over it',
    );
    return createComputerAudioPeer({ backend, log });
  } catch (error) {
    off(errorMessage(error));
    return undefined;
  }
}
