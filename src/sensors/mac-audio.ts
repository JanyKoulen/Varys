import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errorMessage, isRecord } from "../core/unknown.js";
import {
  type AudioPeer,
  CALL_SAMPLE_RATE,
  type CallAudio,
  FRAME_SAMPLES,
  type LocalAudioDevice,
  type LocalAudioRoute,
} from "./call-audio.js";
import {
  createPcm16Reader,
  createRestarts,
  eachLine,
  pcm16Bytes,
  RESTART_MS,
} from "./helper-process.js";
import { createMacSoundRemover } from "./mac-sound.js";
import { cleanDeviceName } from "./protocol.js";
import { createTurnDown, type DeviceVolume } from "./turn-down.js";

// The Mac's own microphone and speaker for Varys, through a small Swift program that uses the
// echo cancelling FaceTime uses. Varys plays what it says there instead of through a browser
// tab, so a busy tab or a slow moment in Chrome can't break up its voice. The program also
// hands over what the Mac itself plays, so music and videos are taken back out of what the
// microphone hears (see mac-sound.ts).

const run = promisify(execFile);

/** The device Varys adds for it, next to "This computer" (the console page). */
export const MAC_AUDIO_DEVICE_ID = "mac-audio";
export const MAC_AUDIO_NAME = "Mac speakers and mic";

/**
 * How far ahead of what is playing Varys keeps the helper: enough to ride out a busy moment in
 * Varys, as when it loads a model, and little enough that a stopped answer stops soon after.
 */
const AHEAD_SAMPLES = (CALL_SAMPLE_RATE * 200) / 1000;
const TICK_MS = 10;
/** The helper reports what it has waiting this often. */
const REPORT_MS = 50;
/** Past this, a report isn't trusted to have kept playing, so a stuck helper isn't flooded. */
const MAX_REPORT_AGE_MS = 2 * REPORT_MS;
/** Breaks in what played are logged at most this often, each with how many there were. */
const SHORTFALL_LOG_MS = 10_000;
/** How often the log says how much of the Mac's own sound was taken out, while it is. */
const MAC_SOUND_LOG_MS = 5 * 60_000;
/**
 * The helper's hint that System Audio Recording may not be allowed. It goes by other apps
 * having an output running, which a paused player keeps, so it can come up although the
 * permission is there.
 */
const NOT_ALLOWED_HINT = "other apps are playing but Varys hears none of it";
/** Sound the Mac played this recently, while Varys said nothing, counts as the Mac playing. */
const OTHER_SOUND_MS = 2000;

/** The Mac's output volume, through AppleScript; none for an output that has no volume. */
export const macOutputVolume: Pick<DeviceVolume, "read" | "write"> = {
  async read() {
    const { stdout } = await run("osascript", ["-e", "output volume of (get volume settings)"]);
    const level = Number(stdout.trim());
    return Number.isFinite(level) ? level / 100 : undefined;
  },
  async write(level) {
    const volume = String(Math.round(Math.min(1, Math.max(0, level)) * 100));
    await run("osascript", ["-e", `set volume output volume ${volume}`]);
  },
};

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.varys.audio</string>
<key>NSMicrophoneUsageDescription</key><string>Varys listens for you through the microphone.</string>
<key>NSAudioCaptureUsageDescription</key><string>Varys keeps what your Mac plays out of what it hears from you.</string>
</dict></plist>
`;

function sourcePath(): string {
  return fileURLToPath(new URL("../../native/mac-audio.swift", import.meta.url));
}

/** Where the helper for this source goes, named by the source's hash so a change builds anew. */
async function helperFiles(binDir: string) {
  const source = await readFile(sourcePath());
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const path = join(binDir, `varys-audio-${hash}`);
  return { path, plainPath: `${path}-plain`, failedNote: `${path}.failed` };
}

/** The helper's path when it is built for this source already, without building it. */
export async function builtMacAudio(binDir: string): Promise<string | undefined> {
  const { path, plainPath, failedNote } = await helperFiles(binDir);
  if (existsSync(path)) return path;
  if (existsSync(plainPath) && existsSync(failedNote)) return plainPath;
  return undefined;
}

/**
 * Builds the helper with the Mac's Swift compiler (part of Xcode's command line tools) the
 * first time, and again whenever its source changes. Returns its path, or why it can't. If the
 * part that hears what the Mac plays doesn't build on this Mac, the helper is built without it
 * (once), and Varys hears and speaks as before.
 */
export async function buildMacAudio(
  binDir: string,
  log: (line: string) => void,
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const { path, plainPath, failedNote } = await helperFiles(binDir);
  const built = await builtMacAudio(binDir);
  if (built !== undefined) return { ok: true, path: built };
  try {
    await run("xcrun", ["--find", "swiftc"]);
  } catch {
    return {
      ok: false,
      reason: "the Swift compiler is missing; install it with `xcode-select --install`",
    };
  }
  log("building the Mac audio helper (once, about half a minute)…");
  await mkdir(binDir, { recursive: true });
  const plist = join(binDir, "varys-audio.plist");
  await writeFile(plist, infoPlist);
  const full = await compile(plist, path, ["-D", "VARYS_MAC_SOUND"]);
  if (full === undefined) return { ok: true, path };
  log(`Mac audio: hearing what the Mac plays didn't build here (${full}); building without it…`);
  await writeFile(failedNote, `${full}\n`);
  const plain = await compile(plist, plainPath, []);
  if (plain === undefined) return { ok: true, path: plainPath };
  return { ok: false, reason: `building it failed: ${plain}` };
}

/** Compiles the helper to `path`, and returns why it failed, if it did. */
async function compile(plist: string, path: string, flags: string[]): Promise<string | undefined> {
  // Its own name, so a setup and a start building at once don't write into one file.
  const building = `${path}.${process.pid}.building`;
  try {
    await run(
      "xcrun",
      [
        "swiftc",
        "-O",
        ...flags,
        sourcePath(),
        "-o",
        building,
        // A command line program needs this to be allowed the microphone.
        "-Xlinker",
        "-sectcreate",
        "-Xlinker",
        "__TEXT",
        "-Xlinker",
        "__info_plist",
        "-Xlinker",
        plist,
      ],
      { timeout: 300_000 },
    );
    await rename(building, path);
    return undefined;
  } catch (error) {
    await rm(building, { force: true });
    const stderr = isRecord(error) && typeof error.stderr === "string" ? error.stderr.trim() : "";
    const detail = stderr || errorMessage(error);
    return detail.split("\n").slice(0, 5).join(" ");
  }
}

/**
 * Has macOS ask for the microphone now, the way it asks when Varys first listens: starts the
 * helper, which asks before anything else, and stops it once it has the answer. Resolves with
 * whether the microphone is allowed, or undefined when the helper stopped for another reason.
 */
export function askMicrophone(
  helper: string,
  options: { signal?: AbortSignal; spawn?: (path: string) => ChildProcess } = {},
): Promise<boolean | undefined> {
  // Fd 3 is open, as the helper writes its levels there once it hears.
  const start =
    options.spawn ?? ((path) => spawn(path, [], { stdio: ["pipe", "ignore", "pipe", "pipe"] }));
  const child = start(helper);
  return new Promise<boolean | undefined>((resolve) => {
    const answer = (allowed: boolean | undefined) => {
      resolve(allowed);
      options.signal?.removeEventListener("abort", stop);
      child.stdin?.end();
      child.kill();
    };
    const stop = () => answer(undefined);
    options.signal?.addEventListener("abort", stop, { once: true });
    // It says "ready" once it hears, which it does only when allowed; code 2 is a no.
    eachLine(child.stderr, (line) => {
      if (line === "ready") answer(true);
    });
    // After its last words on stderr, so a "ready" just before it stopped still counts.
    child.on("close", (code) => answer(code === 2 ? false : undefined));
    child.on("error", () => answer(undefined));
    child.stdin?.on("error", () => {});
  });
}

/** The Mac's microphones and speakers in a "devices <json>" line of the helper; else undefined. */
export function parseMacDevices(line: string): LocalAudioDevice[] | undefined {
  if (!line.startsWith("devices ")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice("devices ".length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.flatMap((entry): LocalAudioDevice[] => {
    if (!isRecord(entry) || typeof entry.uid !== "string" || typeof entry.name !== "string") {
      return [];
    }
    const name = cleanDeviceName(entry.name);
    if (name === undefined) return [];
    return [{ uid: entry.uid, name, input: entry.input === true, output: entry.output === true }];
  });
}

/** The helper's arguments for a route: none follows the Mac's default devices. */
export function routeArgs(route: LocalAudioRoute): string[] {
  return [
    ...(route.microphone === undefined ? [] : ["--microphone", route.microphone]),
    ...(route.speaker === undefined ? [] : ["--speaker", route.speaker]),
  ];
}

export interface MacAudioOptions {
  helper: string;
  log: (line: string) => void;
  spawn?: (path: string, args: string[]) => ChildProcess;
  now?: () => number;
  /** The Mac's output volume; AppleScript unless a test says otherwise. */
  volume?: Pick<DeviceVolume, "read" | "write">;
}

/**
 * The Mac's microphone and speaker as one audio connection, like a phone's call. It keeps the
 * helper running, starting it again when it stops (as it does when the Mac's audio devices
 * change), and closes for good only when it keeps failing.
 */
export function createMacAudioPeer(options: MacAudioOptions): AudioPeer {
  const now = options.now ?? Date.now;
  const start =
    options.spawn ??
    ((path, args) => spawn(path, args, { stdio: ["pipe", "pipe", "pipe", "pipe"] }));
  const closeHandlers = new Set<() => void>();
  /** The Mac's microphones and speakers, as the helper last said. */
  let devices: LocalAudioDevice[] = [];
  const deviceListeners = new Set<() => void>();
  /** The devices picked in Varys; none follows the Mac's default ones. */
  let route: LocalAudioRoute = {};
  /** The helper is being started again for another route, not because it failed. */
  let rerouting = false;
  let audio: CallAudio | undefined;
  let child: ChildProcess | undefined;
  let closed = false;
  const restarts = createRestarts(now);
  let startedAt = 0;
  let pacer: ReturnType<typeof setInterval> | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;
  /**
   * What the Mac plays has reached Varys in this run, so System Audio Recording is allowed:
   * kept across restarts, which come with every change of the Mac's audio devices.
   */
  let heardTheMac = false;
  /** The hint about allowing System Audio Recording was given in this run. */
  let hinted = false;
  /** When the Mac last played something, and when that was Varys. */
  let playedAt: number | undefined;
  let varysAt: number | undefined;
  const volume = options.volume ?? macOutputVolume;
  const turnDown = createTurnDown(
    {
      ...volume,
      playing: async () =>
        playedAt !== undefined &&
        now() - playedAt < OTHER_SOUND_MS &&
        (varysAt === undefined || now() - varysAt >= OTHER_SOUND_MS),
    },
    { log: (line) => options.log(`Mac audio: ${line}`) },
  );

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(pacer);
    clearTimeout(restart);
    child?.kill();
    for (const handler of closeHandlers) handler();
  };

  const launch = () => {
    if (closed || audio === undefined) return;
    const call = audio;
    const helper = start(options.helper, routeArgs(route));
    child = helper;
    startedAt = now();
    // What the helper has waiting, as last reported, when, and what was sent since.
    let level = 0;
    let reportedAt = now();
    let sentSince = 0;
    let ready = false;
    // The Mac's own sound, taken back out of what the microphone hears.
    const remover = createMacSoundRemover();
    let foundDelay: number | undefined;
    let macSoundLoggedAt = now();
    // Times the helper ran out of audio to play, as it reports them, and how many are logged.
    let shortfalls = 0;
    let loggedShortfalls = 0;
    let loggedAt = 0;
    // The longest wait between two pacer ticks since the last log: Varys being busy.
    let lastTick: number | undefined;
    let longestWait = 0;

    const logShortfalls = (force: boolean) => {
      const count = shortfalls - loggedShortfalls;
      if (count <= 0 || (!force && now() - loggedAt < SHORTFALL_LOG_MS)) return;
      options.log(
        `Mac audio ran out of Varys's speech ${count} time${count === 1 ? "" : "s"} and eased over it; ` +
          `Varys was busy for up to ${Math.round(longestWait)} ms`,
      );
      loggedShortfalls = shortfalls;
      loggedAt = now();
      longestWait = 0;
    };

    const logMacSound = () => {
      const delay = remover.delayMs();
      if (delay !== undefined && foundDelay === undefined) {
        options.log(
          `Mac audio hears the Mac's own sound in its microphone, ${delay} ms late, and takes it out`,
        );
      }
      foundDelay = delay;
      if (now() - macSoundLoggedAt < MAC_SOUND_LOG_MS) return;
      macSoundLoggedAt = now();
      const { seconds, quieterDb } = remover.takeReport();
      if (quieterDb === undefined || seconds < 1) return;
      options.log(
        `Mac audio took the Mac's own sound out of its microphone for ${Math.round(seconds)} s ` +
          `of the last ${MAC_SOUND_LOG_MS / 60_000} minutes (${Math.round(quieterDb)} dB quieter, ` +
          `${delay} ms late)`,
      );
    };

    // Pairs of samples: what the microphone heard, then what the Mac played at that moment.
    const read = createPcm16Reader(2);
    helper.stdout?.on("data", (chunk: Buffer) => {
      const [heard, played] = read(chunk) ?? [];
      if (heard === undefined || played === undefined) return;
      const playing = played.some((sample) => sample !== 0);
      heardTheMac ||= playing;
      if (playing) playedAt = now();
      const clean = remover.remove(heard, played);
      if (clean.length > 0) call.heard(clean);
      logMacSound();
    });
    eachLine(helper.stdio[3] as Readable | null | undefined, (line) => {
      const match = /^level (\d+)(?: short (\d+))?$/.exec(line);
      if (match === null) return;
      level = Number(match[1]);
      reportedAt = now();
      sentSince = 0;
      if (match[2] !== undefined) shortfalls = Number(match[2]);
    });
    eachLine(helper.stderr, (line) => {
      const listed = parseMacDevices(line);
      if (listed !== undefined) {
        const before = JSON.stringify(devices);
        devices = listed;
        if (JSON.stringify(listed) !== before) for (const listener of deviceListeners) listener();
        return;
      }
      if (line === "ready") {
        ready = true;
        if (restarts.afterStop) options.log("Mac audio is back");
        return;
      }
      if (line.startsWith(NOT_ALLOWED_HINT)) {
        // Once the Mac's sound came through, the permission is there: after a change of audio
        // devices, a paused player can look like sound that never arrives. Said once a run.
        if (heardTheMac || hinted) return;
        hinted = true;
      }
      options.log(`Mac audio: ${line}`);
    });
    helper.stdin?.on("error", () => {});

    clearInterval(pacer);
    pacer = setInterval(() => {
      const at = now();
      if (lastTick !== undefined) longestWait = Math.max(longestWait, at - lastTick);
      lastTick = at;
      logShortfalls(false);
      if (!ready || helper.stdin === null || helper.stdin.writableNeedDrain) return;
      // What has played since the last report comes off what it said was waiting.
      const age = Math.min(Math.max(0, at - reportedAt), MAX_REPORT_AGE_MS);
      const waiting = Math.max(0, level - (age * CALL_SAMPLE_RATE) / 1000) + sentSince;
      const frames: Int16Array[] = [];
      let sent = 0;
      while (waiting + sent < AHEAD_SAMPLES) {
        const frame = call.nextFrame();
        if (frame.some((sample) => sample !== 0)) varysAt = at;
        frames.push(frame);
        sent += FRAME_SAMPLES;
      }
      sentSince += sent;
      if (frames.length > 0) helper.stdin.write(Buffer.concat(frames.map(pcm16Bytes)));
    }, TICK_MS);
    pacer.unref?.();

    // A helper that couldn't start at all, as when its file is gone, reports an error and may
    // never exit, so either one ends this run, once.
    let ended = false;
    const exited = (code: number | null) => {
      if (ended || child !== helper) return;
      ended = true;
      clearInterval(pacer);
      logShortfalls(true);
      if (closed) return;
      // Stopped by Varys to use other devices: on again at once.
      if (rerouting) {
        rerouting = false;
        launch();
        return;
      }
      // Code 1 with picked devices: voice processing won't run with them, but may with the
      // Mac's default ones.
      if (code === 1 && (route.microphone !== undefined || route.speaker !== undefined)) {
        options.log("Mac audio couldn't use the picked devices; using the Mac's default ones");
        route = {};
        launch();
        return;
      }
      // Code 1: no echo cancelling here; code 2: no microphone access. Trying again won't help.
      if (code === 1 || code === 2) {
        options.log("Mac audio is off; using the console page in Chrome instead");
        close();
        return;
      }
      // Code 3: the Mac's audio devices changed, as when headphones come in: a helper that was
      // running starts again at once. One that stops for it before it got going, as with a
      // device that keeps dropping in and out, waits and counts as stopping.
      const changed = code === 3 && ready && now() - startedAt >= RESTART_MS;
      if (!restarts.tryAgain(startedAt, changed)) {
        options.log("Mac audio keeps stopping; using the console page in Chrome instead");
        close();
        return;
      }
      restart = setTimeout(launch, changed ? 0 : RESTART_MS);
      restart.unref?.();
    };
    helper.on("exit", exited);
    helper.on("error", (error) => {
      options.log(`Mac audio could not start: ${error.message}`);
      exited(null);
    });
  };

  return {
    start(callAudio) {
      audio = callAudio;
      launch();
    },
    onClose(handler) {
      closeHandlers.add(handler);
    },
    quieter: (on) => turnDown(on),
    routes: {
      devices: () => devices,
      onDevices(listener) {
        deviceListeners.add(listener);
        return () => deviceListeners.delete(listener);
      },
      use(next) {
        if (next.microphone === route.microphone && next.speaker === route.speaker) return;
        route = { ...next };
        const name = (uid: string | undefined, role: string) =>
          uid === undefined
            ? `the Mac's default ${role}`
            : (devices.find((device) => device.uid === uid)?.name ?? uid);
        options.log(
          `Mac audio now uses ${name(route.microphone, "microphone")} and ${name(route.speaker, "speaker")}`,
        );
        if (child === undefined || closed) return;
        rerouting = true;
        child.kill();
      },
    },
    close() {
      void turnDown(false);
      close();
    },
  };
}

/**
 * Builds the helper if it needs to and returns the Mac's audio connection, or undefined, after
 * saying why, when this Mac can't have it; Varys then hears and speaks through Chrome as before.
 */
export async function startMacAudio(
  binDir: string,
  log: (line: string) => void,
): Promise<AudioPeer | undefined> {
  try {
    const built = await buildMacAudio(binDir, log);
    if (!built.ok) {
      log(`Mac audio is off (${built.reason}); using the console page in Chrome instead`);
      return undefined;
    }
    return createMacAudioPeer({ helper: built.path, log });
  } catch (error) {
    log(`Mac audio is off (${errorMessage(error)}); using the console page in Chrome instead`);
    return undefined;
  }
}
