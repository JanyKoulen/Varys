import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errorMessage } from "../core/unknown.js";
import { type AudioPeer, CALL_SAMPLE_RATE, type CallAudio } from "./call-audio.js";
import {
  createPcm16Reader,
  createRestarts,
  eachLine,
  pcm16Bytes,
  RESTART_MS,
} from "./helper-process.js";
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
}

/** A peer that says whether its microphone hears its own speaker; see `AudioPeer`. */
export type ComputerAudioPeer = AudioPeer & { readonly echoCancelling: boolean };

export interface ComputerAudioOptions {
  backend: AudioBackend;
  log: (line: string) => void;
  now?: () => number;
}

/** Lines the sound tools print that say nothing new: Varys pausing between sentences. */
const routine = /^(ready|underrun!!!|overrun!!!)/;

/**
 * The computer's microphone and speaker as one audio connection, like a phone's call. Varys's
 * speech is sent in real time while there is any, and what the microphone hears comes back as
 * it is recorded. Recording or playing that stops is started again; audio that keeps stopping
 * closes the connection for good.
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

  const stopProcesses = () => {
    const current = running;
    running = undefined;
    stopPacer?.();
    current?.recorder.kill();
    if (current?.player !== current?.recorder) current?.player.kill();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(restart);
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
      if (!restarts.tryAgain(startedAt)) {
        log("Computer audio keeps stopping; using the console page in the browser instead");
        close();
        return;
      }
      restart = setTimeout(launch, RESTART_MS);
      restart.unref?.();
    };
    for (const child of new Set([recorder, player])) {
      child.on("exit", (code) => exited(code));
      child.on("error", (error) => {
        log(`Computer audio could not run: ${error.message}`);
        exited(null);
      });
    }
  };

  return {
    echoCancelling: backend.echoCancelling,
    start(callAudio) {
      audio = callAudio;
      launch();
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
  let module: string | undefined;
  /** Calls off unloading the echo canceller as Varys exits, once closing did it. */
  let keepAtExit = () => {};
  if (settings.noEcho !== true) {
    const base = [
      "load-module",
      "module-echo-cancel",
      "aec_method=webrtc",
      `source_name=${ECHO_SOURCE}`,
      `sink_name=${ECHO_SINK}`,
      ...(settings.microphone === undefined ? [] : [`source_master=${settings.microphone}`]),
      ...(settings.speaker === undefined ? [] : [`sink_master=${settings.speaker}`]),
    ];
    const named = [
      ...base,
      `source_properties="device.description='Varys microphone'"`,
      `sink_properties="device.description='Varys speaker'"`,
    ];
    // Names in the sound settings are a nicety; an older sound system may only take the rest.
    for (const args of [named, base]) {
      const index = (await command("pactl", args).catch(() => ({ stdout: "" }))).stdout.trim();
      if (/^\d+$/.test(index)) {
        module = index;
        break;
      }
    }
    if (module !== undefined) {
      microphone = ECHO_SOURCE;
      speaker = ECHO_SINK;
      const unload = module;
      keepAtExit = (deps.atExit ?? defaultAtExit)(() => {
        try {
          execFileSync("pactl", ["unload-module", unload], { timeout: 2000, stdio: "ignore" });
        } catch {
          // Gone already, or the sound service stopped first.
        }
      });
    }
  }

  const format = (device: string | undefined) => [
    "--format=s16le",
    `--rate=${CALL_SAMPLE_RATE}`,
    "--channels=1",
    "--client-name=Varys",
    ...(device === undefined ? [] : [`--device=${device}`]),
  ];
  let unloaded = false;
  return {
    label: module === undefined ? "PulseAudio" : "PulseAudio with echo cancelling",
    echoCancelling: module !== undefined || settings.noEcho === true,
    start: () => ({
      // Small pieces from the microphone, so speech reaches Varys without delay.
      recorder: start("parec", [...format(microphone), "--latency-msec=20"]),
      player: start("pacat", [...format(speaker), "--latency-msec=60"]),
    }),
    async close() {
      if (module === undefined || unloaded) return;
      unloaded = true;
      // Unloaded now: at exit it would be unloaded twice, or its number could name another one.
      keepAtExit();
      await command("pactl", ["unload-module", module]).catch(() => {});
    },
  };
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
export function findWindowsCompiler(env: NodeJS.ProcessEnv = process.env): string | undefined {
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
export async function buildWindowsAudio(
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
  const args = [
    ...(settings.microphone === undefined ? [] : ["--microphone", settings.microphone]),
    ...(settings.speaker === undefined ? [] : ["--speaker", settings.speaker]),
  ];
  return {
    label: "Windows audio",
    echoCancelling: settings.noEcho === true,
    start() {
      const helper = start(built.path, args);
      return { recorder: helper, player: helper };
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
