import { Worker } from "node:worker_threads";
import type { PersonDetection, PersonDetector } from "../core/index.js";
import type { DetectorConfig } from "./config.js";
import type { DetectorMessage, DetectorRequest } from "./detector-host.js";
import { decodeJpeg } from "./image.js";
import { faceModels, isModelInstalled, type ModelSpec, modelPath, models } from "./models.js";
import type { ModelRunner } from "./onnx.js";
import { objectReportScore, personScore, seenObjects, toModelInput } from "./rf-detr.js";

export interface ClosablePersonDetector extends PersonDetector {
  close(): Promise<void>;
}

export function createRfDetrDetector(
  runner: ModelRunner,
  options: { threshold: number },
): ClosablePersonDetector {
  return {
    async detect(frame) {
      const outputs = await runner.run(toModelInput(decodeJpeg(frame)));
      const score = personScore(outputs);
      const objects = seenObjects(outputs, objectReportScore);
      return { person: score >= options.threshold, score, objects };
    },
    close: () => runner.close(),
  };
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
 * A person detector that runs in its own thread, so checking a camera never holds up Varys's
 * voice. A thread that dies is started again on the next check.
 */
export async function createThreadDetector(options: {
  start: () => DetectorThread;
  threshold: number;
  now?: () => number;
  /** Told why, when the thread was asked to look for faces and can't. */
  onFacesOff?: (why: string) => void;
}): Promise<ClosablePersonDetector> {
  const now = options.now ?? Date.now;
  let lostAt: number | undefined;
  let thread: DetectorThread | undefined;
  let ready: Promise<void> | undefined;
  let closing = false;
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (result: PersonDetection) => void; reject: (error: Error) => void }
  >();
  let closed: (() => void) | undefined;

  const failAll = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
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
        lostAt = now();
        reject(error);
        failAll(error);
      };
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
          if ("error" in message) waiter.reject(new Error(message.error));
          else {
            waiter.resolve({
              person: message.score >= options.threshold,
              score: message.score,
              brightness: message.brightness,
              objects: message.objects,
              ...(message.faces === undefined ? {} : { faces: message.faces }),
            });
          }
        }
      });
      started.on("error", (error) => lost(error));
      started.on("exit", (code) => {
        if (!closing) lost(new Error(`The person check stopped (exit code ${code})`));
      });
    });
    // Callers see the failure through their own check.
    ready.catch(() => {});
    return ready;
  };

  await connect();

  return {
    async detect(frame) {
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
        current.postMessage({ id, frame });
      });
    },
    async close() {
      if (closing) return;
      closing = true;
      const current = thread;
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

export function detectorModel(config: DetectorConfig): ModelSpec {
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
      if (!(await isModelInstalled(spec, options.home))) {
        throw new Error(`The ${spec.id} model is not installed. Run setup to download it.`);
      }
      let faces: { detector: string; embedder: string } | undefined;
      if (options.faces === true) {
        const installed = await Promise.all(
          faceModels.map((model) => isModelInstalled(model, options.home)),
        );
        if (installed.every(Boolean)) {
          faces = {
            detector: modelPath(models["face-detector-yunet"], options.home),
            embedder: modelPath(models["face-embedder-sface"], options.home),
          };
        } else {
          options.onFacesOff?.("the face models are not installed; run setup to download them");
        }
      }
      const workerData = {
        model: modelPath(spec, options.home),
        threads: config.threads,
        ...(faces === undefined ? {} : { faces }),
      };
      return createThreadDetector({
        start: () => new Worker(new URL("./detector-worker.js", import.meta.url), { workerData }),
        threshold: config.threshold,
        ...(options.onFacesOff === undefined ? {} : { onFacesOff: options.onFacesOff }),
      });
    }
  }
}
