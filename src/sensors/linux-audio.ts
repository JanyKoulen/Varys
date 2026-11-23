import { execFileSync } from "node:child_process";
import {
  type AudioBackend,
  type BackendDeps,
  type ComputerAudioSettings,
  defaultAtExit,
  defaultRun,
  defaultSpawn,
  type Run,
  works,
} from "./audio-backend.js";
import { CALL_SAMPLE_RATE } from "./call-audio.js";

// The computer's own microphone and speaker on Linux, through the sound system's own tools:
// PulseAudio's or PipeWire's (parec and pacat), with their echo cancelling when it loads, or
// else plain ALSA (arecord and aplay).

/** PulseAudio's names for the echo cancelled microphone and speaker Varys adds while it runs. */
export const ECHO_SOURCE = "varys_mic";
export const ECHO_SINK = "varys_speaker";

/** Module indexes of echo cancellers an earlier Varys loaded and didn't unload. */
export function leftoverEchoCancellers(modules: string): string[] {
  return modules
    .split("\n")
    .map((line) => /^(\d+)\s+module-echo-cancel\s.*\bsource_name=varys_mic\b/.exec(line)?.[1])
    .filter((index): index is string => index !== undefined);
}

/** The devices the echo canceller records and plays, by the sound system's names; unset is the default. */
interface Masters {
  microphone?: string | undefined;
  speaker?: string | undefined;
}

/**
 * The sound system's default microphone and speaker, from `pactl info`. Varys's own echo
 * cancelled ones are left out, should the sound system make them the default.
 */
export async function pulseDefaults(command: Run): Promise<Masters> {
  const info = await command("env", ["LC_ALL=C", "pactl", "info"]);
  const named = (label: string) => {
    const name = new RegExp(`^${label}: (.+)$`, "m").exec(info.stdout)?.[1]?.trim();
    return name === undefined || name === ECHO_SOURCE || name === ECHO_SINK ? undefined : name;
  };
  return { microphone: named("Default Source"), speaker: named("Default Sink") };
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
  /** The defaults when Varys last set up for them, for the sides config.json doesn't name. */
  let defaults: Masters = {};
  const readDefaults = () => pulseDefaults(command).catch(() => undefined);
  /** The devices the echo canceller is loaded on, or the default ones. */
  let masters: Masters = {};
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
  const loadEchoCanceller = async (masters: Masters): Promise<boolean> => {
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
  const useDevices = async (wanted: Masters) => {
    masters = wanted;
    if (settings.noEcho !== true && (await loadEchoCanceller(wanted))) {
      microphone = ECHO_SOURCE;
      speaker = ECHO_SINK;
      return;
    }
    microphone = wanted.microphone;
    speaker = wanted.speaker;
  };
  defaults = (await readDefaults()) ?? {};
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
    // The echo canceller stays on the devices that were the default when it loaded, and
    // what parec and pacat record and play may too: both move to new defaults.
    followDefaults: async () => {
      if (settings.microphone !== undefined && settings.speaker !== undefined) return false;
      const now = await readDefaults();
      if (now === undefined || unloaded) return false;
      const moved =
        (settings.microphone === undefined &&
          now.microphone !== undefined &&
          now.microphone !== defaults.microphone) ||
        (settings.speaker === undefined &&
          now.speaker !== undefined &&
          now.speaker !== defaults.speaker);
      if (!moved) return false;
      defaults = now;
      if (module !== undefined) {
        await inTurn(async () => {
          if (unloaded) return;
          await unloadEchoCanceller();
          // Should it not load again, nothing records until it does, as after a restart of
          // the sound system: without it the microphone would hear Varys.
          await loadEchoCanceller(masters);
        });
      }
      return true;
    },
    async close() {
      if (unloaded) return;
      unloaded = true;
      await inTurn(unloadEchoCanceller);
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
