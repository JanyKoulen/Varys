import { execFileSync } from "node:child_process";
import { isRecord } from "../core/unknown.js";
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
import { CALL_SAMPLE_RATE, type LocalAudioRoute } from "./call-audio.js";
import { cleanDeviceName } from "./protocol.js";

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

/**
 * The sound system's own names for Varys's echo cancelled devices, for what a sink plays, and
 * for the stand-in it shows when it has no real speaker ("Dummy Output"), which plays nowhere.
 */
function notADevice(name: string): boolean {
  return (
    name === ECHO_SOURCE || name === ECHO_SINK || name === "auto_null" || name.endsWith(".monitor")
  );
}

/**
 * The microphones or speakers PulseAudio or PipeWire has, by name and description, from
 * `pactl -f json list` or else its plain English listing. What a speaker plays, which it also
 * lists as a source, the stand-in for no speaker, and Varys's own echo cancelled devices are
 * left out.
 */
export async function pulseDevices(
  command: Run,
  kind: "sources" | "sinks",
): Promise<{ uid: string; name: string }[]> {
  const found: { uid: string; name: string }[] = [];
  const add = (uid: unknown, description: unknown) => {
    if (typeof uid !== "string" || uid === "" || notADevice(uid)) return;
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
