import { execFile, spawn as spawnProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage, isRecord } from "../core/unknown.js";
import { type DeviceKind, type DeviceTools, deviceIdFrom, deviceName } from "./device-kind.js";
import { eachLine } from "./helper-process.js";
import { createJpegSplitter } from "./jpeg-stream.js";
import { keepRunning } from "./program-runner.js";
import { compileSwift, swiftCompilerMissing, swiftHelperPath } from "./swift-helper.js";

// This computer's own camera as Varys's eyes, without a browser tab: the Mac's built-in camera,
// a USB webcam, or an iPhone nearby as a Continuity Camera. `varys camera on` adds one to
// config.json, and Varys keeps it on until `varys camera off`.
//
// On a Mac a small Swift program reads the camera with AVFoundation, as OBS's Mac camera source
// does, so nothing needs installing beyond the Swift compiler the audio helper uses already. On
// Linux and Windows ffmpeg reads it, through v4l2 and DirectShow, the inputs go2rtc's
// `ffmpeg:device?video=0` uses there. Either way the pictures come as an MJPEG stream, as a
// program device's do (program-device.ts), and are scaled down as a phone's page scales them.

/** One entry of `webcams` in config.json. */
export const webcamEntry = z
  .object({
    name: deviceName,
    /**
     * Which of this computer's cameras: its name or part of it ("FaceTime", "iPhone"), or on
     * Linux its /dev/video path. The computer's default camera otherwise.
     */
    camera: z.string().trim().min(1).max(200).exactOptional(),
    /** Pictures a second; three, as a phone sends, unless said. */
    framesPerSecond: z.number().min(0.2).max(15).exactOptional(),
  })
  .strict();

export type WebcamSettings = z.infer<typeof webcamEntry>;

export const DEFAULT_WEBCAM_FPS = 3;
/** As wide as a phone's page sends its pictures. */
const WIDEST = 640;
/**
 * Asked for the first time, macOS waits for the user to allow the camera, which can take a
 * while: the helper isn't stopped as stalled until long after that.
 */
const WEBCAM_STALL_MS = 120_000;

/** What `varys camera on` names the camera it adds, e.g. "Mac camera". */
export function webcamName(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "Mac camera" : "Computer camera";
}

const macPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.varys.camera</string>
<key>NSCameraUsageDescription</key><string>Varys looks through the camera to see who is there.</string>
</dict></plist>
`;

/** The Mac's camera helper, built the first time and again when its source changes. */
export async function buildMacCamera(
  binDir: string,
  log: (line: string) => void = () => {},
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const path = await swiftHelperPath(binDir, "mac-camera.swift", "varys-camera");
  if (existsSync(path)) return { ok: true, path };
  const missing = await swiftCompilerMissing();
  if (missing !== undefined) return { ok: false, reason: missing };
  log("building the Mac camera helper (once, about half a minute)…");
  await mkdir(binDir, { recursive: true });
  const plist = join(binDir, "varys-camera.plist");
  await writeFile(plist, macPlist);
  const failed = await compileSwift("mac-camera.swift", plist, path);
  return failed === undefined
    ? { ok: true, path }
    : { ok: false, reason: `building it failed: ${failed}` };
}

/** The helper's arguments for an entry. */
export function macCameraArguments(entry: WebcamSettings): string[] {
  return [
    ...(entry.camera === undefined ? [] : ["--camera", entry.camera]),
    "--fps",
    String(entry.framesPerSecond ?? DEFAULT_WEBCAM_FPS),
    "--width",
    String(WIDEST),
  ];
}

/** The arguments that have ffmpeg read a camera (its input arguments) and write JPEG pictures. */
export function ffmpegWebcamArguments(input: readonly string[], framesPerSecond: number): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...input,
    "-an",
    "-vf",
    `fps=${framesPerSecond},scale='min(${WIDEST},iw)':-2`,
    "-f",
    "image2pipe",
    "-c:v",
    "mjpeg",
    "-q:v",
    "5",
    "-",
  ];
}

/** The cameras in what `ffmpeg -list_devices true -f dshow -i dummy` says on Windows. */
export function parseDshowCameras(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /"([^"]+)"\s+\(video\)/.exec(line);
    if (match?.[1] !== undefined) names.push(match[1]);
  }
  return names;
}

/** One of this computer's cameras, as `varys camera` lists them. */
export interface ComputerCamera {
  name: string;
  /** How an entry's `camera` names it: its name, or on Linux its /dev/video path. */
  pick: string;
}

/** Linux's cameras, from /sys/class/video4linux: the ones that capture pictures. */
async function linuxCameras(root = "/sys/class/video4linux"): Promise<ComputerCamera[]> {
  const entries = await readdir(root).catch(() => [] as string[]);
  const found: ComputerCamera[] = [];
  for (const entry of entries.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))) {
    if (!/^video\d+$/.test(entry)) continue;
    // A camera often has a second node for its metadata, at index 1; the pictures come at 0.
    const index = await readFile(join(root, entry, "index"), "utf8").catch(() => "0");
    if (index.trim() !== "0") continue;
    const name = (await readFile(join(root, entry, "name"), "utf8").catch(() => entry)).trim();
    found.push({ name, pick: `/dev/${entry}` });
  }
  return found;
}

function runText(
  command: string,
  args: readonly string[],
  options: { okOnFailure?: boolean } = {},
): Promise<{ out: string; err: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, out, err) => {
        if (error !== null && !(options.okOnFailure === true && typeof err === "string")) {
          reject(error);
          return;
        }
        resolve({ out: String(out), err: String(err) });
      },
    );
  });
}

/** Windows' cameras, as ffmpeg finds them; it ends with an error after listing them. */
async function windowsCameras(): Promise<ComputerCamera[]> {
  const { err } = await runText(
    "ffmpeg",
    ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
    { okOnFailure: true },
  );
  return parseDshowCameras(err).map((name) => ({ name, pick: name }));
}

/** This computer's cameras; on a Mac it builds the camera helper first if it must. */
export async function listComputerCameras(
  binDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ComputerCamera[]> {
  if (platform === "linux") return linuxCameras();
  if (platform === "win32") return windowsCameras();
  if (platform !== "darwin") return [];
  const built = await buildMacCamera(binDir);
  if (!built.ok) throw new Error(built.reason);
  const { out } = await runText(built.path, ["--list"]);
  const list: unknown = JSON.parse(out);
  return Array.isArray(list)
    ? list.flatMap((item) =>
        isRecord(item) && typeof item.name === "string"
          ? [{ name: item.name, pick: item.name }]
          : [],
      )
    : [];
}

/**
 * Has macOS ask for the camera now, while the user is at the terminal, rather than when Varys
 * first looks. Resolves with whether it is allowed, or undefined when the helper failed.
 */
export function askMacCamera(helper: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const child = spawnProcess(helper, ["--ask"], { stdio: ["ignore", "ignore", "pipe"] });
    eachLine(child.stderr, () => {});
    child.once("error", () => resolve(undefined));
    child.once("close", (code) => resolve(code === 0 ? true : code === 2 ? false : undefined));
  });
}

/** The command that reads an entry's camera on this computer, or why there is none. */
export async function webcamCommand(
  entry: WebcamSettings,
  tools: Pick<DeviceTools, "binDir" | "platform" | "log">,
): Promise<{ ok: true; command: [string, ...string[]] } | { ok: false; reason: string }> {
  const platform = tools.platform ?? process.platform;
  const fps = entry.framesPerSecond ?? DEFAULT_WEBCAM_FPS;
  if (platform === "darwin") {
    if (tools.binDir === undefined) return { ok: false, reason: "no folder to build it in" };
    const built = await buildMacCamera(tools.binDir, tools.log);
    return built.ok ? { ok: true, command: [built.path, ...macCameraArguments(entry)] } : built;
  }
  if (platform === "linux") {
    let device = entry.camera;
    if (device === undefined || !device.startsWith("/dev/")) {
      const wanted = device?.toLowerCase();
      const cameras = await linuxCameras();
      const found =
        wanted === undefined
          ? cameras[0]
          : cameras.find((camera) => camera.name.toLowerCase().includes(wanted));
      if (found === undefined) {
        return {
          ok: false,
          reason: wanted === undefined ? "no camera found" : `no camera called ${entry.camera}`,
        };
      }
      device = found.pick;
    }
    return {
      ok: true,
      command: ["ffmpeg", ...ffmpegWebcamArguments(["-f", "v4l2", "-i", device], fps)],
    };
  }
  if (platform === "win32") {
    let name = entry.camera;
    if (name === undefined) {
      try {
        name = (await windowsCameras())[0]?.name;
      } catch (error) {
        return {
          ok: false,
          reason: `couldn't list the cameras with ffmpeg: ${errorMessage(error)}`,
        };
      }
      if (name === undefined) return { ok: false, reason: "no camera found" };
    }
    return {
      ok: true,
      command: ["ffmpeg", ...ffmpegWebcamArguments(["-f", "dshow", "-i", `video=${name}`], fps)],
    };
  }
  return { ok: false, reason: `Varys can't read a camera on ${platform} by itself yet` };
}

/** This computer's own camera: `webcams` in config.json, added by `varys camera on`. */
export const webcamKind: DeviceKind<WebcamSettings> = {
  key: "webcams",
  noun: "webcam",
  example: 'varys devices add webcam "Mac camera" --camera FaceTime   (or simply: varys camera on)',
  entry: webcamEntry,
  deviceId: (entry) => deviceIdFrom("webcam", entry.name),
  start(entry, link, tools) {
    let closed = false;
    let stopRunning: (() => void) | undefined;
    void webcamCommand(entry, tools).then(
      (found) => {
        if (closed) return;
        if (!found.ok) {
          tools.log(`${entry.name}: no camera (${found.reason})`);
          return;
        }
        const pictures = () => createJpegSplitter((jpeg) => link.frame(jpeg));
        let split = pictures();
        stopRunning = keepRunning(
          entry.name,
          {
            what: "camera",
            command: found.command,
            onStart() {
              split = pictures();
            },
            onOutput: (chunk) => split(chunk),
            onLive: (camera) => link.status({ camera, microphone: false, speaker: false }),
          },
          { ...tools, stallMs: tools.stallMs ?? WEBCAM_STALL_MS },
        );
      },
      (error: unknown) => {
        if (!closed) tools.log(`${entry.name}: no camera (${errorMessage(error)})`);
      },
    );
    return {
      close() {
        closed = true;
        stopRunning?.();
      },
    };
  },
};
