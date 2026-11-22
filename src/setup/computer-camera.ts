import { join } from "node:path";
import { type ControlClient, NotRunningError } from "../control/control-client.js";
import type { VarysPaths } from "../core/paths.js";
import {
  askMacCamera,
  buildMacCamera,
  type WebcamSettings,
  webcamEntry,
  webcamKind,
  webcamName,
} from "../sensors/webcam.js";
import {
  parseAppConfig,
  readConfigFile,
  removeAddedDevice,
  saveAddedDevice,
  savePlaceChoice,
} from "./config.js";

// Turning this computer's own camera on and off as Varys's eyes, without a browser tab: what
// `varys camera on` and `off` do, and the live view's w key. On adds the camera to config.json,
// which a running Varys follows within seconds (app/added-devices.ts), and picks it as the
// camera; off takes it out, and the camera goes back to automatic.

export interface CameraSwitch {
  paths: Pick<VarysPaths, "config" | "home">;
  client: Pick<ControlClient, "use" | "places">;
  /** Says what takes a moment, such as building the Mac's camera helper the first time. */
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
  /** Asks macOS for the camera; the camera helper's question unless a test says otherwise. */
  askMac?: (binDir: string, log: (line: string) => void) => Promise<string | undefined>;
  /** How long to wait for a running Varys to have the camera on; for tests. */
  waitMs?: number;
}

/** Why the Mac's camera can't be used, or undefined once macOS allows it. */
async function askMac(binDir: string, log: (line: string) => void): Promise<string | undefined> {
  const built = await buildMacCamera(binDir, log);
  if (!built.ok) return `the Mac camera helper isn't ready: ${built.reason}`;
  const allowed = await askMacCamera(built.path);
  return allowed === false
    ? "macOS doesn't allow the camera for this terminal. Allow it in System Settings, Privacy & Security, Camera, then try again."
    : undefined;
}

/** This computer's cameras config.json has Varys look through. */
export async function computerCameras(path: string): Promise<readonly WebcamSettings[]> {
  const added = parseAppConfig(await readConfigFile(path)).addedDevices;
  return (added[webcamKind.key] ?? []).flatMap((entry) => {
    const parsed = webcamEntry.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Has Varys look through this computer's camera, the one named or else the one it used before
 * or the default one, and picks it as the camera. Resolves with its name and whether a running
 * Varys has it on, or with why it can't be used.
 */
export async function turnComputerCameraOn(
  context: CameraSwitch,
  camera?: string,
): Promise<
  { ok: true; name: string; state: "on" | "not running" | "not on" } | { ok: false; reason: string }
> {
  const platform = context.platform ?? process.platform;
  const log = context.log ?? (() => {});
  if (platform === "darwin") {
    const problem = await (context.askMac ?? askMac)(join(context.paths.home, "bin"), log);
    if (problem !== undefined) return { ok: false, reason: problem };
  }
  const [before] = await computerCameras(context.paths.config);
  const which = camera ?? before?.camera;
  const { entry } = await saveAddedDevice(context.paths.config, webcamKind, {
    ...before,
    name: before?.name ?? webcamName(platform),
    ...(which === undefined ? {} : { camera: which }),
  });
  return { ok: true, name: entry.name, state: await pickWhenOn(context, entry.name) };
}

/** How long a running Varys gets to have the camera on before it is said not to be. */
const COME_ON_MS = 15_000;
const CHECK_MS = 500;

/**
 * Waits for a running Varys to have the camera on, which it does within seconds of config.json
 * changing, then picks it as the camera wherever it is.
 */
async function pickWhenOn(
  context: CameraSwitch,
  name: string,
): Promise<"on" | "not running" | "not on"> {
  const id = webcamKind.deviceId({ name });
  const deadline = Date.now() + (context.waitMs ?? COME_ON_MS);
  for (;;) {
    let places: Awaited<ReturnType<ControlClient["places"]>>;
    try {
      places = await context.client.places();
    } catch (error) {
      if (error instanceof NotRunningError) return "not running";
      throw error;
    }
    const place = places.find((each) => each.options.camera.some((device) => device.id === id));
    if (place !== undefined) {
      await context.client.use({ role: "camera", device: id, place: place.id });
      return "on";
    }
    if (Date.now() >= deadline) return "not on";
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS));
  }
}

/**
 * Has Varys stop looking through this computer's camera: takes it out of config.json, and a
 * place that picked it goes back to automatic. Resolves with the names taken out.
 */
export async function turnComputerCameraOff(context: CameraSwitch): Promise<string[]> {
  const cameras = await computerCameras(context.paths.config);
  const names: string[] = [];
  for (const camera of cameras) {
    const removed = await removeAddedDevice(context.paths.config, camera.name);
    if (removed !== undefined) names.push(removed.name);
  }
  if (names.length === 0) return names;
  const picked = (chosen: string | undefined) =>
    chosen !== undefined &&
    names.some(
      (name) =>
        name.toLowerCase() === chosen.toLowerCase() || webcamKind.deviceId({ name }) === chosen,
    );
  const { places } = parseAppConfig(await readConfigFile(context.paths.config));
  for (const [place, choice] of Object.entries(places)) {
    if (!picked(choice.camera)) continue;
    try {
      await context.client.use({ role: "camera", place });
    } catch (error) {
      if (!(error instanceof NotRunningError)) throw error;
      await savePlaceChoice(context.paths.config, place, "camera", undefined);
    }
  }
  return names;
}
