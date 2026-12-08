// @ts-check
// A Varys adapter for Home Assistant: what happens in the home reaches Varys as events, such as
// `doorbell_pressed`, `motion` or `door_opened`, in the place of the device the user adds it as,
// so routines (`on: doorbell_pressed`) and waits run on them. With a camera set, its picture goes
// with each event. It speaks Varys device protocol 1 on its input and output; see
// docs/devices.md in the Varys folder.

import { createInterface } from "node:readline";
import { watchHome } from "./home-assistant.mjs";
import { eventFor, eventsOf, watchedDomains } from "./home-events.mjs";

/** Varys takes a picture of at most this size. */
const maxPictureBytes = 1024 * 1024;
const pictureWaitMs = 5000;

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
// Varys closes the input when it lets the device go.
lines.on("close", () => process.exit(0));

/** @param {Record<string, unknown>} message */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** @param {string} line one line for Varys's log, after the device's name */
function log(line) {
  process.stderr.write(`${line}\n`);
}

/**
 * @param {string} problem said as the reason the adapter stopped
 * @returns {never}
 */
function stop(problem) {
  log(problem);
  process.exit(1);
}

/** @type {Record<string, unknown>} */
const settings = await new Promise((resolve) => {
  const wait = setTimeout(() => stop("Varys didn't answer hello"), 10_000);
  lines.on("line", (line) => {
    const message = parseLine(line);
    if (message?.type !== "welcome") return;
    clearTimeout(wait);
    resolve(isRecord(message.settings) ? message.settings : {});
  });
  send({ type: "hello", protocol: 1 });
});

if (typeof WebSocket !== "function") stop("This needs Node 22.4 or newer");
const url = homeAddress(settings.url);
const token = settings.token === undefined ? "" : String(settings.token).trim();
if (url === undefined) {
  stop("url should be Home Assistant's address, like http://homeassistant.local:8123");
}
if (token === "") stop("token is missing: make one in Home Assistant's profile, under Security");
const camera =
  typeof settings.camera === "string" && settings.camera.trim() !== ""
    ? settings.camera.trim()
    : undefined;
if (camera !== undefined && !camera.startsWith("camera."))
  stop(`camera should be a camera's entity id, like camera.front_door`);
const wanted = entityMatcher(settings.entities);

/** The events this device said it may send, to say again only when they change. */
let said = "";
/** Events wait for the one before them, so each goes after its own picture. */
let queue = Promise.resolve();

watchHome({
  url,
  token,
  domains: watchedDomains,
  log,
  // Only tests set these, so as not to wait a second to try again or half a minute for a ping.
  retryMs: Number(process.env.VARYS_TEST_RETRY_MS) || undefined,
  pingMs: Number(process.env.VARYS_TEST_PING_MS) || undefined,
  onStates(states) {
    const names = new Set(
      [...states]
        .filter(([entityId]) => wanted(entityId))
        .flatMap(([entityId, state]) => eventsOf(entityId, state)),
    );
    const events = [...names].sort().slice(0, 32);
    if (JSON.stringify(events) === said) return;
    said = JSON.stringify(events);
    send({ type: "status", camera: false, microphone: false, speaker: false, events });
  },
  onChange(entityId, before, after) {
    if (!wanted(entityId)) return;
    // Home Assistant's own clock, when it says, so this computer's being off doesn't matter.
    const event = eventFor(entityId, before, after, after.changedAt ?? Date.now());
    if (event === undefined) return;
    queue = queue.then(async () => {
      if (camera !== undefined) await sendPicture(camera);
      send({ type: "event", ...event });
    });
  },
});

/**
 * Sends the camera's picture as it is now, or nothing when Home Assistant has none to give.
 * @param {string} entityId
 */
async function sendPicture(entityId) {
  try {
    // Home Assistant makes the picture smaller only when given both sizes.
    const response = await fetch(`${url}/api/camera_proxy/${entityId}?width=1280&height=720`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(pictureWaitMs),
    });
    if (!response.ok) {
      return log(`No picture from ${entityId}: Home Assistant said ${response.status}`);
    }
    if (!(response.headers.get("content-type") ?? "").includes("jpeg")) {
      return log(`No picture from ${entityId}: it isn't a JPEG`);
    }
    if (Number(response.headers.get("content-length") ?? 0) > maxPictureBytes) {
      await response.body?.cancel();
      return log(`The picture from ${entityId} is too large to send`);
    }
    const jpeg = Buffer.from(await response.arrayBuffer());
    if (jpeg.length > maxPictureBytes) {
      return log(`The picture from ${entityId} is too large to send`);
    }
    const frame = Buffer.concat([Buffer.from([1]), jpeg]);
    process.stdout.write(`${JSON.stringify({ type: "binary", bytes: frame.length })}\n`);
    process.stdout.write(frame);
  } catch (error) {
    log(`No picture from ${entityId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Home Assistant's address from the `url` setting: only where it is, so an address copied from
 * the browser with a page in it works too.
 * @param {unknown} setting
 * @returns {string | undefined}
 */
function homeAddress(setting) {
  try {
    const address = new URL(String(setting).trim());
    return /^https?:$/.test(address.protocol) ? address.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which entities the device is for: those the `entities` setting lists, where `*` matches any
 * part of an id, or every one when it lists none. A list may also be written as one string,
 * split at commas or spaces.
 * @param {unknown} setting
 * @returns {(entityId: string) => boolean}
 */
function entityMatcher(setting) {
  const listed = (
    typeof setting === "string" ? setting.split(/[\s,]+/) : Array.isArray(setting) ? setting : []
  )
    .filter((item) => typeof item === "string" && item.trim() !== "")
    .map((item) => String(item).trim());
  if (listed.length === 0) return () => true;
  const patterns = listed.map(
    (item) =>
      new RegExp(
        `^${item
          .split("*")
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      ),
  );
  return (entityId) => patterns.some((pattern) => pattern.test(entityId));
}

/**
 * @param {string} line
 * @returns {Record<string, unknown> | undefined}
 */
function parseLine(line) {
  try {
    const parsed = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
