import { type ChildProcess, spawn as spawnProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { defined } from "../core/defined.js";
import { type DeviceKind, deviceIdFrom, deviceName } from "./device-kind.js";
import { eachLine, stopProcess } from "./helper-process.js";
import { jpegSize, MAX_DECODE_MEGAPIXELS } from "./jpeg-size.js";
import { createJpegSplitter, isJpeg, MAX_PICTURE_BYTES } from "./jpeg-stream.js";
import { createMicrophonePeer, keepRunning } from "./program-runner.js";
import { decoded, redact } from "./redact.js";

// A camera that Varys reads by its address instead of one that connects to it: a camera on the
// network, a camera system's stream (Home Assistant, Frigate, go2rtc), or one plugged into a box
// without a screen. A picture's or an MJPEG stream's http address is read directly; anything
// else (an rtsp:// stream, /dev/video0 on Linux) is read with ffmpeg, when it is installed. Each
// camera becomes a device of its own, with a camera, and its microphone when asked for. See
// docs/devices.md.

/** One entry of `cameras` in config.json. */
const networkCameraEntry = z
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
    /**
     * Sent with each request to an http address, e.g. Home Assistant's
     * `{ "Authorization": "Bearer <token>" }`. Their values stay out of the log.
     */
    headers: z
      .record(
        z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, { message: "must be a header's name" }),
        z.string().regex(/^[^\r\n]*$/, { message: "must be one line" }),
      )
      .exactOptional(),
    /** Varys also hears through the camera's own microphone, read with ffmpeg. */
    microphone: z.boolean().exactOptional(),
  })
  .strict();

export type NetworkCameraSettings = z.infer<typeof networkCameraEntry>;

const DEFAULT_FRAMES_PER_SECOND = 2;

/** A camera's device id, from its name: "Front door" is "camera-front-door". */
export function cameraDeviceId(name: string): string {
  return deviceIdFrom("camera", name);
}

/** Whether ffmpeg, rather than Varys itself, reads the camera. */
function isHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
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
  /** Sent with each request to an http address. */
  headers: Readonly<Record<string, string>>;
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
 * The rest of a picture's bytes, after `head`. A picture larger than any camera's is given up
 * on as it arrives, rather than held whole: whatever answers at the address can send anything.
 */
async function readPicture(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  head: Uint8Array,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [head];
  let length = head.length;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    length += value.length;
    if (length > MAX_PICTURE_BYTES) {
      await reader.cancel();
      throw new Error(`its picture is larger than ${MAX_PICTURE_BYTES / 1_000_000} MB`);
    }
    chunks.push(value);
  }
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
        headers: { ...options.headers, ...defined({ authorization }) },
        signal: timeout
          ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          : signal,
      });
      if (response.status !== 401) return response;
      await response.body?.cancel();
      if (user === "" && password === "") {
        throw new Error(
          Object.keys(options.headers).length > 0
            ? "it didn't accept the login in its headers"
            : "it asks for a user name and password; put them in its address",
        );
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
    kind = isJpeg(head) ? "picture" : start.startsWith("--") ? "stream" : undefined;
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
  let picture = await readPicture(reader, head);
  let due = Date.now();
  for (;;) {
    if (!isJpeg(picture)) throw new Error("its picture isn't a JPEG");
    onPicture(picture);
    due = Math.max(due + interval, Date.now());
    await wait(due - Date.now(), signal);
    if (signal.aborted) return;
    const response = await request(true);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`it answered ${response.status} ${response.statusText}`.trim());
    }
    const next = response.body?.getReader();
    if (next === undefined) throw new Error("it sent nothing");
    picture = await readPicture(next, new Uint8Array(0));
  }
}

/** The arguments that have ffmpeg open a camera, with its headers for an http address. */
function ffmpegInput(url: string, headers: Readonly<Record<string, string>>): string[] {
  const lines = Object.entries(headers).map(([key, value]) => `${key}: ${value}\r\n`);
  const input = /^rtsps?:\/\//i.test(url)
    ? ["-rtsp_transport", "tcp", "-i", url]
    : url.startsWith("/dev/video")
      ? ["-f", "v4l2", "-i", url]
      : [...(isHttp(url) && lines.length > 0 ? ["-headers", lines.join("")] : []), "-i", url];
  return ["-nostdin", "-hide_banner", "-loglevel", "error", ...input];
}

/** The arguments that have ffmpeg write what a camera's microphone hears as raw 16 kHz audio. */
export function ffmpegAudioArguments(
  url: string,
  headers: Readonly<Record<string, string>> = {},
): string[] {
  return [...ffmpegInput(url, headers), "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"];
}

/** The arguments that have ffmpeg read a camera and write JPEG pictures to its output. */
export function ffmpegArguments(
  url: string,
  framesPerSecond: number,
  headers: Readonly<Record<string, string>> = {},
): string[] {
  return [
    ...ffmpegInput(url, headers),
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
      ffmpeg = options.spawn(
        "ffmpeg",
        ffmpegArguments(url, options.framesPerSecond, options.headers),
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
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
    const stop = () => stopProcess(ffmpeg);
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
  const headers = settings.headers ?? {};
  const closing = new AbortController();
  let viaFfmpeg = !isHttp(url);
  let live = false;
  let everLive = false;
  let reported = false;
  let toldTooLarge = false;
  /** A camera's pictures above what Varys decodes are said once, with what helps. */
  const checkSize = (jpeg: Uint8Array) => {
    if (toldTooLarge) return;
    const size = jpegSize(jpeg);
    if (size === undefined) return;
    const megapixels = (size.width * size.height) / 1_000_000;
    if (megapixels <= MAX_DECODE_MEGAPIXELS) return;
    toldTooLarge = true;
    options.log(
      `${name}: its pictures are ${size.width} × ${size.height} (${megapixels.toFixed(1)} megapixels), more than the ${MAX_DECODE_MEGAPIXELS} Varys can look at; set the camera to send smaller ones, or give Varys its RTSP stream, which ffmpeg makes smaller`,
    );
  };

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
        checkSize(jpeg);
        options.onPicture(jpeg);
      };
      watch();
      let failure: unknown;
      try {
        if (viaFfmpeg) {
          await readWithFfmpeg({
            url,
            headers,
            interval,
            signal,
            onPicture,
            framesPerSecond,
            spawn: options.spawn ?? spawnProcess,
          });
        } else {
          await readHttp({
            url,
            headers,
            interval,
            signal,
            onPicture,
            fetch: options.fetch ?? fetch,
          });
        }
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(watchdog);
      }
      if (closing.signal.aborted) return;
      if (failure instanceof NotPictures && !everLive) {
        // Something ffmpeg may understand, such as an HLS or MP4 stream. A camera that has sent
        // pictures over HTTP and then answers a page, while it starts up or after its login
        // expires, is only failing for now, so it is tried again over HTTP like any failure.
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
          `${name}: ${everLive ? "lost the picture" : "no picture"} (${hideSecrets(reason, settings)}); trying again`,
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

/** A line for the log without the camera's password, keys and the values of its headers. */
function hideSecrets(text: string, settings: NetworkCameraSettings): string {
  const values = Object.values(settings.headers ?? {}).flatMap((value) => [
    value,
    // "Bearer abc…": the token on its own, too.
    ...value.split(/\s+/).filter((part) => part.length >= 8),
  ]);
  return values
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length)
    .reduce((clean, value) => clean.split(value).join("***"), redact(text, settings.url));
}

/** Cameras Varys reads by their address: `cameras` in config.json. */
export const networkCameraKind: DeviceKind<NetworkCameraSettings> = {
  key: "cameras",
  noun: "camera",
  example:
    'varys devices add camera "Front door" --url rtsp://user:password@192.168.1.20:554/stream2',
  entry: networkCameraEntry,
  deviceId: (entry) => cameraDeviceId(entry.name),
  // A camera, on while pictures come in, and its microphone while ffmpeg hears it; no speaker.
  start(entry, link, tools) {
    let camera = false;
    let microphone = false;
    const say = () => link.status({ camera, microphone, speaker: false });
    const pictures = startNetworkCamera(entry, {
      ...tools,
      onPicture: (jpeg) => link.frame(jpeg),
      onLive(live) {
        camera = live;
        say();
      },
    });
    if (entry.microphone !== true) return pictures;
    // With no speaker of its own, there is no echo to keep out.
    const mic = createMicrophonePeer(16_000, true);
    link.call(mic.peer);
    const stopHearing = keepRunning(
      entry.name,
      {
        what: "microphone",
        command: ["ffmpeg", ...ffmpegAudioArguments(entry.url, entry.headers)],
        hide: (text) => hideSecrets(text, entry),
        onStart: () => mic.restart(),
        onOutput: (chunk) => mic.hear(chunk),
        onLive(live) {
          microphone = live;
          say();
        },
      },
      tools,
    );
    return {
      close() {
        stopHearing();
        mic.peer.close();
        pictures.close();
      },
    };
  },
};
