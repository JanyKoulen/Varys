import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { type DeviceKind, deviceName } from "./device-kind.js";
import { eachLine } from "./helper-process.js";

// A camera that Varys reads by its address instead of one that connects to it: a camera on the
// network, or one plugged into a box without a screen. A picture's or an MJPEG stream's http
// address is read directly; anything else (an rtsp:// stream, /dev/video0 on Linux) is read
// with ffmpeg, when it is installed. Each camera becomes a device of its own, with a camera and
// nothing else. See docs/devices.md.

/** One entry of `cameras` in config.json. */
export const networkCameraEntry = z
  .object({
    name: deviceName,
    /** Where its picture comes from; a user name and password can be in the address. */
    url: z
      .string()
      .refine((url) => /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(url) || url.startsWith("/dev/"), {
        message: "must be an address such as rtsp://… or http://…, or a /dev/video device",
      }),
    /** Pictures a second Varys takes; two by default. */
    framesPerSecond: z.number().min(0.2).max(10).exactOptional(),
  })
  .strict();

export type NetworkCameraSettings = z.infer<typeof networkCameraEntry>;

export const DEFAULT_FRAMES_PER_SECOND = 2;

/** A camera's device id, from its name: "Front door" is "camera-front-door". */
export function cameraDeviceId(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `camera-${slug === "" ? createHash("sha256").update(name).digest("hex").slice(0, 8) : slug}`;
}

/** Whether ffmpeg, rather than Varys itself, reads the camera. */
function isHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Query parameters that cameras take a password or key in. */
const secretParameter = /pass|pwd|token|key|secret|auth|sig/i;

/** `text` with its %-escapes undone, or as it is when they don't make sense. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Whatever in the address must stay out of the log: the password and keys, each as written
 * and as decoded, longest first. It reads the address as written rather than through `URL`,
 * which turns escapes it doesn't like into an error and hides how the address spelled them.
 */
function secretsOf(url: string): string[] {
  const secrets = new Set<string>();
  const add = (raw: string) => {
    const plain = decoded(raw.replaceAll("+", " "));
    for (const form of [raw, decoded(raw), plain, encodeURIComponent(plain)]) secrets.add(form);
  };
  // A password may hold an @ of its own: the user name and password end at the last one.
  const userInfo = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\s]*)@/i.exec(url)?.[1];
  const colon = userInfo?.indexOf(":") ?? -1;
  if (userInfo !== undefined && colon >= 0) add(userInfo.slice(colon + 1));
  const query = (url.split("#")[0] ?? "").split("?").slice(1).join("?");
  for (const pair of query.split("&")) {
    const at = pair.indexOf("=");
    if (at > 0 && secretParameter.test(decoded(pair.slice(0, at)))) add(pair.slice(at + 1));
  }
  return [...secrets].filter((secret) => secret !== "").sort((a, b) => b.length - a.length);
}

/** A line for the log, with the address's user name, password and keys taken out. */
export function redact(text: string, url: string): string {
  let clean = text;
  for (const secret of secretsOf(url)) clean = clean.split(secret).join("***");
  return clean.replace(/\/\/[^/\s]*@/g, "//***@");
}

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
/** Bytes kept while waiting for a picture's end; past this the stream isn't pictures. */
const MAX_PICTURE_BYTES = 8_000_000;

/**
 * Cuts a stream of JPEG pictures, such as an MJPEG stream or ffmpeg's output, into whole
 * pictures. It follows each picture's own structure rather than looking for an end marker, so
 * a small picture inside a picture (a camera's thumbnail) doesn't end it early. Bytes between
 * pictures, such as an MJPEG stream's part headers, are skipped.
 */
export function createJpegSplitter(
  onPicture: (jpeg: Uint8Array) => void,
): (chunk: Uint8Array) => void {
  let buffer = new Uint8Array(0);
  // Where the picture being read starts in `buffer`, and how far it has been read.
  let start = -1;
  let at = 0;
  let inScan = false;

  const findStart = (from: number): number => {
    for (let index = from; index + 1 < buffer.length; index++) {
      if (buffer[index] === 0xff && buffer[index + 1] === SOI) return index;
    }
    return -1;
  };

  const drop = (upTo: number) => {
    buffer = buffer.slice(upTo);
    start = -1;
    at = 0;
    inScan = false;
  };

  return (chunk) => {
    const joined = new Uint8Array(buffer.length + chunk.length);
    joined.set(buffer);
    joined.set(chunk, buffer.length);
    buffer = joined;
    for (;;) {
      if (start < 0) {
        start = findStart(0);
        if (start < 0) {
          // Keep a last 0xff: it may be the first half of the next picture's start.
          buffer = buffer.slice(Math.max(0, buffer.length - 1));
          return;
        }
        at = start + 2;
        inScan = false;
      }
      let ended = -1;
      let broken = false;
      while (at + 1 < buffer.length) {
        if (inScan) {
          // Inside the compressed data a marker is 0xff followed by anything but 0 (a stuffed
          // byte) or a restart marker.
          if (buffer[at] !== 0xff) {
            at += 1;
            continue;
          }
          const next = buffer[at + 1] ?? 0;
          if (next === 0 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
            at += next === 0xff ? 1 : 2;
            continue;
          }
          inScan = false;
        }
        if (buffer[at] !== 0xff) {
          broken = true;
          break;
        }
        const marker = buffer[at + 1] ?? 0;
        if (marker === 0xff) {
          at += 1;
          continue;
        }
        if (marker === EOI) {
          ended = at + 2;
          break;
        }
        if (marker === SOI) {
          broken = true;
          break;
        }
        if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          at += 2;
          continue;
        }
        if (at + 3 >= buffer.length) break;
        const length = ((buffer[at + 2] ?? 0) << 8) | (buffer[at + 3] ?? 0);
        if (length < 2) {
          broken = true;
          break;
        }
        if (at + 2 + length > buffer.length) break;
        at += 2 + length;
        if (marker === SOS) inScan = true;
      }
      if (ended >= 0) {
        onPicture(buffer.slice(start, ended));
        drop(ended);
        continue;
      }
      if (broken) {
        // Not a picture after all: look for the next one after this start.
        const next = findStart(start + 2);
        drop(next < 0 ? Math.max(0, buffer.length - 1) : next);
        continue;
      }
      if (buffer.length - start > MAX_PICTURE_BYTES) drop(buffer.length);
      return;
    }
  };
}

/** A user name and password, answered the way the camera asks: Basic or Digest. */
function createHttpAuth(user: string, password: string) {
  let header: ((method: string, uri: string) => string) | undefined;
  return {
    /** What to send with a request, once the camera has asked. */
    header: (method: string, uri: string) => header?.(method, uri),
    /** Takes the camera's challenge; false when it is one Varys can't answer. */
    challenge(wwwAuthenticate: string | null): boolean {
      if (wwwAuthenticate === null) return false;
      const digest = /Digest\s+(.*)/i.exec(wwwAuthenticate);
      if (digest) {
        const fields = new Map<string, string>();
        for (const match of (digest[1] ?? "").matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g)) {
          fields.set((match[1] ?? "").toLowerCase(), match[2] ?? match[3] ?? "");
        }
        const algorithm = (fields.get("algorithm") ?? "MD5").toUpperCase();
        const hash = algorithm === "SHA-256" ? "sha256" : algorithm === "MD5" ? "md5" : undefined;
        if (hash === undefined) return false;
        const digestOf = (text: string) => createHash(hash).update(text).digest("hex");
        const realm = fields.get("realm") ?? "";
        const nonce = fields.get("nonce") ?? "";
        const opaque = fields.get("opaque");
        const qop = (fields.get("qop") ?? "")
          .split(",")
          .map((value) => value.trim())
          .includes("auth");
        let count = 0;
        header = (method, uri) => {
          const known = digestOf(`${user}:${realm}:${password}`);
          const asked = digestOf(`${method}:${uri}`);
          count += 1;
          const nc = count.toString(16).padStart(8, "0");
          const cnonce = randomBytes(8).toString("hex");
          const response = qop
            ? digestOf(`${known}:${nonce}:${nc}:${cnonce}:auth:${asked}`)
            : digestOf(`${known}:${nonce}:${asked}`);
          const parts = [
            `username="${user}"`,
            `realm="${realm}"`,
            `nonce="${nonce}"`,
            `uri="${uri}"`,
            `algorithm=${algorithm}`,
            `response="${response}"`,
            ...(qop ? [`qop=auth`, `nc=${nc}`, `cnonce="${cnonce}"`] : []),
            ...(opaque === undefined ? [] : [`opaque="${opaque}"`]),
          ];
          return `Digest ${parts.join(", ")}`;
        };
        return true;
      }
      if (/Basic/i.test(wwwAuthenticate)) {
        const basic = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
        header = () => basic;
        return true;
      }
      return false;
    },
  };
}

/** The address gives something other than a picture or an MJPEG stream; ffmpeg may read it. */
class NotPictures extends Error {}
/** ffmpeg isn't installed. */
class NoFfmpeg extends Error {}

type Fetch = typeof fetch;

interface SourceOptions {
  url: string;
  interval: number;
  signal: AbortSignal;
  onPicture: (jpeg: Uint8Array) => void;
}

/** A single request should answer within this. */
const REQUEST_TIMEOUT_MS = 10_000;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Reads a camera's http address: a picture, taken again every `interval`, or an MJPEG stream.
 * Returns when the signal is aborted; throws when the camera stops answering.
 */
async function readHttp(options: SourceOptions & { fetch: Fetch }): Promise<void> {
  const { signal, onPicture, interval } = options;
  const address = new URL(options.url);
  const user = decoded(address.username);
  const password = decoded(address.password);
  address.username = "";
  address.password = "";
  const auth = createHttpAuth(user, password);
  const uri = `${address.pathname}${address.search}`;

  const request = async (timeout: boolean): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      const authorization = auth.header("GET", uri);
      const response = await options.fetch(address, {
        headers: authorization === undefined ? {} : { authorization },
        signal: timeout
          ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          : signal,
      });
      if (response.status !== 401) return response;
      await response.body?.cancel();
      if (user === "" && password === "") {
        throw new Error("it asks for a user name and password; put them in its address");
      }
      // A second refusal, or a way of asking Varys can't answer, means the password is wrong.
      if (attempt > 0 || !auth.challenge(response.headers.get("www-authenticate"))) {
        throw new Error("it didn't accept the user name and password");
      }
    }
  };

  const first = await request(false);
  if (!first.ok) {
    await first.body?.cancel();
    throw new Error(`it answered ${first.status} ${first.statusText}`.trim());
  }
  const type = (first.headers.get("content-type") ?? "").toLowerCase();
  const reader = first.body?.getReader();
  if (reader === undefined) throw new Error("it sent nothing");
  let kind: "stream" | "picture" | undefined = type.startsWith("multipart/")
    ? "stream"
    : /^image\/jpe?g/.test(type)
      ? "picture"
      : undefined;
  let head = new Uint8Array(0);
  if (kind === undefined) {
    // Some cameras don't say what they send, or say it wrong: look at it instead.
    while (head.length < 2) {
      const { done, value } = await reader.read();
      if (done) break;
      head = new Uint8Array(Buffer.concat([head, value]));
    }
    const start = Buffer.from(head.subarray(0, 64)).toString("latin1").trimStart();
    kind =
      head[0] === 0xff && head[1] === SOI
        ? "picture"
        : start.startsWith("--")
          ? "stream"
          : undefined;
    if (kind === undefined) {
      await reader.cancel();
      throw new NotPictures(`it sends ${type || "something"} rather than JPEG pictures`);
    }
  }

  if (kind === "stream") {
    // An MJPEG stream may send many more pictures than asked for. A picture a little early
    // is taken, so the rate comes out right whatever the camera's own.
    let due = 0;
    const split = createJpegSplitter((jpeg) => {
      const now = Date.now();
      if (now < due - interval * 0.2) return;
      due = Math.max(due, now) + interval;
      onPicture(jpeg);
    });
    split(head);
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) throw new Error("its stream ended");
      split(value);
    }
  }

  // A picture: taken again on the beat, so a slow answer doesn't slow the rate down.
  const chunks: Uint8Array[] = [head];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  let picture = new Uint8Array(Buffer.concat(chunks));
  let due = Date.now();
  for (;;) {
    if (picture[0] !== 0xff || picture[1] !== SOI) throw new Error("its picture isn't a JPEG");
    onPicture(picture);
    due = Math.max(due + interval, Date.now());
    await wait(due - Date.now(), signal);
    if (signal.aborted) return;
    const response = await request(true);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`it answered ${response.status} ${response.statusText}`.trim());
    }
    picture = new Uint8Array(await response.arrayBuffer());
  }
}

/** The arguments that have ffmpeg read a camera and write JPEG pictures to its output. */
export function ffmpegArguments(url: string, framesPerSecond: number): string[] {
  const input = /^rtsps?:\/\//i.test(url)
    ? ["-rtsp_transport", "tcp", "-i", url]
    : url.startsWith("/dev/video")
      ? ["-f", "v4l2", "-i", url]
      : ["-i", url];
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...input,
    "-an",
    // No wider than 1280: plenty for seeing who is there, and quick to look at.
    "-vf",
    `fps=${framesPerSecond},scale='min(1280,iw)':-2`,
    "-f",
    "image2pipe",
    "-c:v",
    "mjpeg",
    "-q:v",
    "5",
    "-",
  ];
}

/** Reads the camera with ffmpeg. Returns when the signal is aborted; throws when ffmpeg stops. */
function readWithFfmpeg(
  options: SourceOptions & { framesPerSecond: number; spawn: typeof spawnProcess },
): Promise<void> {
  const { signal, url } = options;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    let ffmpeg: ChildProcess;
    try {
      ffmpeg = options.spawn("ffmpeg", ffmpegArguments(url, options.framesPerSecond), {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      return reject(error);
    }
    // ffmpeg's last words say why it stopped.
    let lastSaid: string | undefined;
    eachLine(ffmpeg.stderr, (line) => {
      lastSaid = line;
    });
    const split = createJpegSplitter(options.onPicture);
    ffmpeg.stdout?.on("data", (chunk: Buffer) => split(chunk));
    const stop = () => ffmpeg.kill();
    signal.addEventListener("abort", stop, { once: true });
    ffmpeg.once("error", (error: NodeJS.ErrnoException) => {
      signal.removeEventListener("abort", stop);
      reject(error.code === "ENOENT" ? new NoFfmpeg("ffmpeg isn't installed") : error);
    });
    ffmpeg.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return resolve();
      reject(new Error(lastSaid ?? `ffmpeg stopped (${code ?? "killed"})`));
    });
  });
}

/** What went wrong, in the words of whatever failed: "connect ECONNREFUSED …", not "fetch failed". */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message === "fetch failed" && error.cause instanceof Error
    ? error.cause.message
    : error.message;
}

export interface NetworkCameraOptions {
  /** Each picture, a JPEG. */
  onPicture: (jpeg: Uint8Array) => void;
  /** Whether pictures are coming in: on with the first, off when they stop. */
  onLive: (live: boolean) => void;
  log: (line: string) => void;
  fetch?: Fetch;
  spawn?: typeof spawnProcess;
  /** How long to wait before trying again, doubling each time up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  /** A camera that sends nothing for this long is started over. */
  stallMs?: number;
}

export interface NetworkCamera {
  close(): void;
}

const RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;
const STALL_MS = 20_000;

/**
 * Reads a camera by its address until closed. When it stops sending pictures, Varys says so once
 * and keeps trying again, less often the longer it is gone, and says when it is back.
 */
export function startNetworkCamera(
  settings: NetworkCameraSettings,
  options: NetworkCameraOptions,
): NetworkCamera {
  const { name, url } = settings;
  const framesPerSecond = settings.framesPerSecond ?? DEFAULT_FRAMES_PER_SECOND;
  const interval = 1000 / framesPerSecond;
  const retryMs = options.retryMs ?? RETRY_MS;
  const maxRetryMs = options.maxRetryMs ?? MAX_RETRY_MS;
  const stallMs = options.stallMs ?? STALL_MS;
  const closing = new AbortController();
  let viaFfmpeg = !isHttp(url);
  let live = false;
  let everLive = false;
  let reported = false;

  const setLive = (now: boolean) => {
    if (live === now) return;
    live = now;
    options.onLive(now);
  };

  const run = async () => {
    let delay = retryMs;
    while (!closing.signal.aborted) {
      const attempt = new AbortController();
      const signal = AbortSignal.any([closing.signal, attempt.signal]);
      let stalled = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const watch = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          stalled = true;
          attempt.abort();
        }, stallMs);
      };
      const onPicture = (jpeg: Uint8Array) => {
        if (signal.aborted) return;
        watch();
        delay = retryMs;
        if (!everLive) options.log(`${name}: camera on`);
        else if (reported) options.log(`${name}: the picture is back`);
        everLive = true;
        reported = false;
        setLive(true);
        options.onPicture(jpeg);
      };
      watch();
      let failure: unknown;
      try {
        if (viaFfmpeg) {
          await readWithFfmpeg({
            url,
            interval,
            signal,
            onPicture,
            framesPerSecond,
            spawn: options.spawn ?? spawnProcess,
          });
        } else {
          await readHttp({ url, interval, signal, onPicture, fetch: options.fetch ?? fetch });
        }
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(watchdog);
      }
      if (closing.signal.aborted) return;
      if (failure instanceof NotPictures) {
        // Something ffmpeg may understand, such as an HLS or MP4 stream.
        viaFfmpeg = true;
        continue;
      }
      setLive(false);
      if (failure instanceof NoFfmpeg) {
        options.log(
          `${name}: Varys reads this camera with ffmpeg, which isn't installed; install it and start Varys again`,
        );
        return;
      }
      if (!reported) {
        const reason = stalled
          ? `nothing for ${Math.round(stallMs / 1000)} seconds`
          : reasonOf(failure);
        options.log(
          `${name}: ${everLive ? "lost the picture" : "no picture"} (${redact(reason, url)}); trying again`,
        );
        reported = true;
      }
      await wait(delay, closing.signal);
      delay = Math.min(delay * 2, maxRetryMs);
    }
  };
  void run();

  return {
    close() {
      closing.abort();
    },
  };
}

/** Cameras Varys reads by their address: `cameras` in config.json. */
export const networkCameraKind: DeviceKind<NetworkCameraSettings> = {
  key: "cameras",
  noun: "camera",
  entry: networkCameraEntry,
  deviceId: (entry) => cameraDeviceId(entry.name),
  // A camera and nothing else, on while pictures come in.
  start: (entry, link, tools) =>
    startNetworkCamera(entry, {
      ...tools,
      onPicture: (jpeg) => link.frame(jpeg),
      onLive: (live) => link.status({ camera: live, microphone: false, speaker: false }),
    }),
};
