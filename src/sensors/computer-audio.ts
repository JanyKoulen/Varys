import type { ChildProcess } from "node:child_process";
import { defined } from "../core/defined.js";
import { errorMessage } from "../core/unknown.js";
import type { AudioBackend, ComputerAudioSettings } from "./audio-backend.js";
import type {
  AudioPeer,
  CallAudio,
  LocalAudioDevice,
  LocalAudioRoute,
  LocalAudioRoutes,
} from "./call-audio.js";
import {
  createPcm16Reader,
  createRestarts,
  eachLine,
  pcm16Bytes,
  RESTART_MS,
} from "./helper-process.js";
import { alsaBackend, pulseBackend } from "./linux-audio.js";
import { startSpeechPacer } from "./speech-pacer.js";
import { windowsBackend } from "./windows-audio.js";

// The computer's own microphone and speaker on Linux and Windows, without a browser tab, so a
// box with no screen can run Varys: one of the ways to record and play (linux-audio.ts,
// windows-audio.ts) run as one audio connection, like a phone's call.

/** The device Varys adds for it, next to "This computer" (the console page). */
export const COMPUTER_AUDIO_DEVICE_ID = "computer-audio";
export const COMPUTER_AUDIO_NAME = "Computer speakers and mic";

/** The Windows helper's exit code when it can't open the microphone or speaker. */
const EXIT_NO_DEVICE = 2;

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
