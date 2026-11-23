import { Worker } from "node:worker_threads";
import { defined } from "../core/defined.js";
import type { PersonDetection, PersonDetector } from "../core/providers.js";
import type { DetectorConfig } from "./config.js";
import type { DetectorMessage, DetectorRequest } from "./detector-host.js";
import {
  faceModels,
  isVisionModelInstalled,
  models,
  type VisionModelSpec,
  visionModelPath,
} from "./models.js";

// The person detector Varys's cameras are checked with: RF-DETR (rf-detr.ts) run by ONNX Runtime,
// and optionally the face models (faces.ts), all inside a worker thread (detector-worker.ts,
// detector-host.ts). This file is the main thread's side: it sends frames to the thread, matches
// answers to requests, and starts a thread that died or got stuck again.

export interface ClosablePersonDetector extends PersonDetector {
  close(): Promise<void>;
}

/** What the client needs of the detector thread; a `Worker`, or a fake in tests. */
export interface DetectorThread {
  postMessage(message: DetectorRequest | { close: true }): void;
  on(event: "message", handler: (message: DetectorMessage) => void): void;
  on(event: "error", handler: (error: Error) => void): void;
  on(event: "exit", handler: (code: number) => void): void;
  terminate(): Promise<number>;
}

/** How long a closing detector thread gets to release its model before it is stopped. */
const CLOSE_WAIT_MS = 2000;
/** A thread that died is started again no sooner than this, so a broken model isn't reloaded on every frame. */
const RESTART_MS = 10_000;
/**
 * A thread that has frames to answer and answers none for this long is stuck, and is stopped
 * and started again, as Frigate does with a detector stuck for 10 s. A check takes well under
 * a second; this leaves room for a slow computer checking several cameras at once.
 */
const STUCK_MS = 30_000;

/**
 * A person detector that runs in its own thread, so checking a camera never holds up Varys's
 * voice. A thread that dies is started again on the next check.
 */
export async function createThreadDetector(options: {
  start: () => DetectorThread;
  threshold: number;
  now?: () => number;
  /** Told why, when the thread was asked to look for faces and can't. */
  onFacesOff?: (why: string) => void;
  /** How long a thread may leave frames unanswered before it counts as stuck. */
  stuckMs?: number;
}): Promise<ClosablePersonDetector> {
  const now = options.now ?? Date.now;
  const stuckMs = options.stuckMs ?? STUCK_MS;
  let lostAt: number | undefined;
  let thread: DetectorThread | undefined;
  /** Gives up on the running thread, failing what it was asked. */
  let loseThread: ((error: Error) => void) | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let ready: Promise<void> | undefined;
  let closing = false;
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (result: PersonDetection) => void; reject: (error: Error) => void }
  >();
  let closed: (() => void) | undefined;
  /** The thread `close` waits for. */
  let closingThread: DetectorThread | undefined;

  const failAll = (error: Error) => {
    clearTimeout(watchdog);
    watchdog = undefined;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  /**
   * Waits for the thread to answer one of the frames it has. Started when it is given one and
   * nothing is waited for yet, and again after each answer; more frames don't put it off.
   */
  const watch = (restart: boolean) => {
    if (restart) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
    if (watchdog !== undefined || pending.size === 0) return;
    const current = thread;
    watchdog = setTimeout(() => {
      watchdog = undefined;
      if (current === undefined || thread !== current) return;
      loseThread?.(new Error(`The person check stopped answering for ${stuckMs / 1000} s`));
      void current.terminate();
    }, stuckMs);
    watchdog.unref?.();
  };

  const connect = (): Promise<void> => {
    if (ready !== undefined) return ready;
    const started = options.start();
    thread = started;
    ready = new Promise<void>((resolve, reject) => {
      const lost = (error: Error) => {
        if (thread !== started) return;
        thread = undefined;
        ready = undefined;
        loseThread = undefined;
        lostAt = now();
        reject(error);
        failAll(error);
      };
      loseThread = lost;
      started.on("message", (message) => {
        if ("ready" in message) {
          if (message.facesOff !== undefined) options.onFacesOff?.(message.facesOff);
          resolve();
        } else if ("failed" in message) {
          lost(new Error(message.failed));
          void started.terminate();
        } else if ("closed" in message) closed?.();
        else {
          const waiter = pending.get(message.id);
          if (waiter === undefined) return;
          pending.delete(message.id);
          watch(true);
          if ("error" in message) waiter.reject(new Error(message.error));
          else {
            waiter.resolve({
              person: message.score >= options.threshold,
              score: message.score,
              brightness: message.brightness,
              objects: message.objects,
              ...defined({ faces: message.faces }),
            });
          }
        }
      });
      started.on("error", (error) => lost(error));
      started.on("exit", (code) => {
        // The thread being closed ended: it has nothing left to release.
        if (closing) {
          if (started === closingThread) closed?.();
        } else lost(new Error(`The person check stopped (exit code ${code})`));
      });
    });
    // Callers see the failure through their own check.
    ready.catch(() => {});
    return ready;
  };

  await connect();

  return {
    async detect(frame, camera) {
      if (closing) throw new Error("The person check is closed");
      if (ready === undefined && lostAt !== undefined && now() - lostAt < RESTART_MS) {
        throw new Error("The person check stopped; it starts again shortly");
      }
      await connect();
      const current = thread;
      if (current === undefined) throw new Error("The person check stopped");
      const id = nextId++;
      return new Promise<PersonDetection>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        current.postMessage({ id, frame, ...defined({ camera }) });
        watch(false);
      });
    },
    async close() {
      if (closing) return;
      closing = true;
      const current = thread;
      closingThread = current;
      // As if it were lost, so a check still waiting for it to start fails too.
      loseThread?.(new Error("The person check is closed"));
      thread = undefined;
      failAll(new Error("The person check is closed"));
      if (current === undefined) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_WAIT_MS);
        closed = () => {
          clearTimeout(timer);
          resolve();
        };
        current.postMessage({ close: true });
      });
      await current.terminate();
    },
  };
}

export function detectorModel(config: DetectorConfig): VisionModelSpec {
  switch (config.provider) {
    case "rf-detr-nano":
      return config.model === "fp32" ? models["rf-detr-nano"] : models["rf-detr-nano-int8"];
  }
}

/**
 * Loads the configured detector. The model must already be downloaded (see `ensureModel`).
 * With `faces`, it also tells the faces in view, if the face models are downloaded.
 */
export async function loadPersonDetector(
  config: DetectorConfig,
  options: { home?: string; faces?: boolean; onFacesOff?: (why: string) => void } = {},
): Promise<ClosablePersonDetector> {
  switch (config.provider) {
    case "rf-detr-nano": {
      const spec = detectorModel(config);
      if (!(await isVisionModelInstalled(spec, options.home))) {
        throw new Error(
          `The ${spec.id} model is not installed. Run \`varys setup\` to download it.`,
        );
      }
      let faces: { detector: string; embedder: string } | undefined;
      if (options.faces === true) {
        const installed = await Promise.all(
          faceModels.map((model) => isVisionModelInstalled(model, options.home)),
        );
        if (installed.every(Boolean)) {
          faces = {
            detector: visionModelPath(models["face-detector-yunet"], options.home),
            embedder: visionModelPath(models["face-embedder-sface"], options.home),
          };
        } else {
          options.onFacesOff?.(
            "the face models are not installed; run `varys setup` to download them",
          );
        }
      }
      const workerData = {
        model: visionModelPath(spec, options.home),
        threads: config.threads,
        ...defined({ faces }),
      };
      return createThreadDetector({
        start: () => new Worker(new URL("./detector-worker.js", import.meta.url), { workerData }),
        threshold: config.threshold,
        ...defined({ onFacesOff: options.onFacesOff }),
      });
    }
  }
}
