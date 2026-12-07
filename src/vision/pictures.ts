import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { defined } from "../core/defined.js";
import type { JpegBytes } from "../core/providers.js";
import { downscaleJpeg, type Shrunk } from "./image.js";
import {
  type LookOptions,
  lookAtPicture,
  type PictureAnswer,
  type PictureLook,
  type PictureRequest,
} from "./picture-host.js";

// Comparing frames starts with decoding each whole JPEG, in plain JavaScript: about 40 ms for a
// phone's 640 x 360 frame, 130 ms at 1280 x 720 and 250 ms for a 1600 px picture of the screen.
// A watch or a wait does it every few seconds, a camera watch four times a second, and on
// Varys's main thread each one would hold up its voice. So it is done in a thread of its own
// (picture-worker.ts, picture-host.ts), shared by every watch and wait. A photo or frame made
// smaller to hand on, which takes up to 2 s for a 12 megapixel photo, is made there too.

export interface Pictures {
  /**
   * A JPEG's tiny grey picture, and the picture made smaller when `fit` asks, made in the picture
   * thread; rejects with why when it doesn't decode.
   */
  look(jpeg: JpegBytes, options?: LookOptions): Promise<PictureLook>;
  /**
   * A photo or frame re-encoded no larger than `side` on its long side, made in the picture
   * thread; rejects with why when it doesn't decode.
   */
  shrink(jpeg: JpegBytes, side: number, quality: number): Promise<Shrunk>;
}

/** What the client needs of the picture thread; a `Worker`, or a fake in tests. */
export interface PictureThread {
  postMessage(message: PictureRequest): void;
  on(event: "message", handler: (message: PictureAnswer) => void): void;
  on(event: "error", handler: (error: Error) => void): void;
  on(event: "exit", handler: (code: number) => void): void;
  terminate(): Promise<number>;
  /** Keeps Varys running while a picture is being looked at, and not otherwise. */
  ref?(): void;
  unref?(): void;
}

/**
 * A thread with no picture to look at for this long is stopped, giving back the 100 MB or so it
 * holds; the next picture starts one again in about 100 ms. Watches and waits look far more often.
 */
const IDLE_MS = 30_000;
/**
 * A thread that died is started again no sooner than this, so one that can't start isn't started
 * again for every picture.
 */
const RESTART_MS = 5_000;

/**
 * Pictures looked at in a thread `start` starts when there is one to look at. One left idle is
 * stopped, and one that stopped is started again when needed.
 */
export function createPictureThread(
  start: () => PictureThread,
  options: { idleMs?: number; restartMs?: number; now?: () => number } = {},
): Pictures {
  const idleMs = options.idleMs ?? IDLE_MS;
  const restartMs = options.restartMs ?? RESTART_MS;
  const now = options.now ?? Date.now;
  let thread: PictureThread | undefined;
  let lostAt: number | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (answer: PictureAnswer) => void; reject: (error: Error) => void }
  >();

  const connect = (): PictureThread => {
    clearTimeout(idle);
    idle = undefined;
    if (thread !== undefined) return thread;
    if (lostAt !== undefined && now() - lostAt < restartMs) {
      throw new Error("The picture thread stopped; it starts again shortly");
    }
    const started = start();
    thread = started;
    const lost = (error: Error) => {
      if (thread !== started) return;
      thread = undefined;
      lostAt = now();
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    };
    started.on("message", (answer) => {
      const waiter = pending.get(answer.id);
      if (waiter === undefined) return;
      pending.delete(answer.id);
      if (pending.size === 0) {
        started.unref?.();
        idle = setTimeout(() => {
          if (thread !== started || pending.size > 0) return;
          thread = undefined;
          void started.terminate();
        }, idleMs);
        idle.unref?.();
      }
      if ("error" in answer) waiter.reject(new Error(answer.error));
      else waiter.resolve(answer);
    });
    started.on("error", lost);
    started.on("exit", (code) => lost(new Error(`The picture thread stopped (exit code ${code})`)));
    return started;
  };

  /** Sends the thread what `request` makes, given its id, and resolves with its answer. */
  const ask = async (request: (id: number) => PictureRequest) => {
    const current = connect();
    const id = nextId++;
    return new Promise<PictureAnswer>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      current.ref?.();
      current.postMessage(request(id));
    });
  };

  return {
    async look(jpeg, options = {}) {
      const answer = await ask((id) => ({ id, jpeg, ...options }));
      if (!("thumb" in answer)) throw new Error("The picture thread answered something else");
      return defined({ thumb: answer.thumb, smaller: answer.smaller });
    },
    async shrink(jpeg, side, quality) {
      const answer = await ask((id) => ({ id, jpeg, shrink: { side, quality } }));
      if (!("shrunk" in answer)) throw new Error("The picture thread answered something else");
      return answer.shrunk;
    },
  };
}

/** Pictures looked at right here, on the thread that asks. */
export const picturesHere: Pictures = {
  look: async (jpeg, options) => lookAtPicture(jpeg, options),
  shrink: async (jpeg, side, quality) => downscaleJpeg(jpeg, side, quality),
};

const workerFile = new URL("./picture-worker.js", import.meta.url);
let shared: Pictures | undefined;

/**
 * The picture thread every watch, wait and photo shares. Run from the TypeScript sources, as the
 * tests are, there is no built worker to start, and pictures are looked at right here.
 */
export function sharedPictures(): Pictures {
  shared ??= existsSync(fileURLToPath(workerFile))
    ? createPictureThread(() => {
        const worker = new Worker(workerFile);
        worker.unref();
        return worker;
      })
    : picturesHere;
  return shared;
}
