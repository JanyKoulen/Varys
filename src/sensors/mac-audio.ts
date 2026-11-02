import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type AudioPeer, CALL_SAMPLE_RATE, type CallAudio, FRAME_SAMPLES } from "./call-audio.js";

// The Mac's own microphone and speaker for Varys, through a small Swift program that uses the
// echo cancelling FaceTime uses. Varys plays what it says there instead of through a browser
// tab, so a busy tab or a slow moment in Chrome can't break up its voice.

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
/** A helper that dies is started again after this, up to `MAX_RESTARTS` times in a row. */
const RESTART_MS = 2000;
const MAX_RESTARTS = 5;
/** Running this long counts as working, so the restart count starts over. */
const STEADY_MS = 60_000;

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.varys.audio</string>
<key>NSMicrophoneUsageDescription</key><string>Varys listens for you through the microphone.</string>
</dict></plist>
`;

function sourcePath(): string {
  return fileURLToPath(new URL("../../native/mac-audio.swift", import.meta.url));
}

/**
 * Builds the helper with the Mac's Swift compiler (part of Xcode's command line tools) the
 * first time, and again whenever its source changes. Returns its path, or why it can't.
 */
export async function buildMacAudio(
  binDir: string,
  log: (line: string) => void,
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const source = await readFile(sourcePath());
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const path = join(binDir, `varys-audio-${hash}`);
  if (existsSync(path)) return { ok: true, path };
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
  const building = `${path}.building`;
  await writeFile(plist, infoPlist);
  try {
    await run(
      "xcrun",
      [
        "swiftc",
        "-O",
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
    return { ok: true, path };
  } catch (error) {
    await rm(building, { force: true });
    const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
    return { ok: false, reason: `building it failed: ${detail.split("\n").slice(0, 5).join(" ")}` };
  }
}

export interface MacAudioOptions {
  helper: string;
  log: (line: string) => void;
  spawn?: (path: string) => ChildProcess;
  now?: () => number;
}

/** Each sample as two little-endian bytes. */
function bytesOf(samples: Int16Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

/**
 * The Mac's microphone and speaker as one audio connection, like a phone's call. It keeps the
 * helper running, starting it again when it stops (as it does when the Mac's audio devices
 * change), and closes for good only when it keeps failing.
 */
export function createMacAudioPeer(options: MacAudioOptions): AudioPeer {
  const now = options.now ?? Date.now;
  const start =
    options.spawn ?? ((path) => spawn(path, [], { stdio: ["pipe", "pipe", "pipe", "pipe"] }));
  const closeHandlers = new Set<() => void>();
  let audio: CallAudio | undefined;
  let child: ChildProcess | undefined;
  let closed = false;
  let failures = 0;
  let startedAt = 0;
  let pacer: ReturnType<typeof setInterval> | undefined;
  let restart: ReturnType<typeof setTimeout> | undefined;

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
    const helper = start(options.helper);
    child = helper;
    startedAt = now();
    // What the helper has waiting, as last reported, when, and what was sent since.
    let level = 0;
    let reportedAt = now();
    let sentSince = 0;
    let ready = false;
    let carry: Buffer | undefined;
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

    helper.stdout?.on("data", (chunk: Buffer) => {
      const bytes = carry === undefined ? chunk : Buffer.concat([carry, chunk]);
      const even = bytes.length - (bytes.length % 2);
      carry = even < bytes.length ? bytes.subarray(even) : undefined;
      if (even === 0) return;
      const samples = new Int16Array(even / 2);
      for (let index = 0; index < samples.length; index++) {
        samples[index] = bytes.readInt16LE(index * 2);
      }
      call.heard(samples);
    });
    let reports = "";
    helper.stdio[3]?.on("data", (chunk: Buffer) => {
      reports += chunk.toString("utf8");
      const lines = reports.split("\n");
      reports = lines.pop() ?? "";
      for (const line of lines) {
        const match = /^level (\d+)(?: short (\d+))?$/.exec(line.trim());
        if (match === null) continue;
        level = Number(match[1]);
        reportedAt = now();
        sentSince = 0;
        if (match[2] !== undefined) shortfalls = Number(match[2]);
      }
    });
    let lines = "";
    helper.stderr?.on("data", (chunk: Buffer) => {
      lines += chunk.toString("utf8");
      const parts = lines.split("\n");
      lines = parts.pop() ?? "";
      for (const line of parts) {
        if (line === "ready") {
          ready = true;
          if (failures > 0) options.log("Mac audio is back");
          continue;
        }
        if (line.trim() !== "") options.log(`Mac audio: ${line}`);
      }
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
        frames.push(call.nextFrame());
        sent += FRAME_SAMPLES;
      }
      sentSince += sent;
      if (frames.length > 0) helper.stdin.write(Buffer.concat(frames.map(bytesOf)));
    }, TICK_MS);
    pacer.unref?.();

    helper.on("exit", (code) => {
      if (child !== helper) return;
      clearInterval(pacer);
      logShortfalls(true);
      if (closed) return;
      // Code 1: no echo cancelling here; code 2: no microphone access. Trying again won't help.
      if (code === 1 || code === 2) {
        options.log("Mac audio is off; using the console page in Chrome instead");
        close();
        return;
      }
      // Code 3: the Mac's audio devices changed, as when headphones come in.
      if (code === 3 || now() - startedAt > STEADY_MS) failures = 0;
      failures += 1;
      if (failures > MAX_RESTARTS) {
        options.log("Mac audio keeps stopping; using the console page in Chrome instead");
        close();
        return;
      }
      restart = setTimeout(launch, code === 3 ? 0 : RESTART_MS);
      restart.unref?.();
    });
    helper.on("error", (error) => {
      options.log(`Mac audio could not start: ${error.message}`);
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
    close,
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
    log(`Mac audio is off (${(error as Error).message}); using the console page in Chrome instead`);
    return undefined;
  }
}
