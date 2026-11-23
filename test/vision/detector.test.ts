import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseVisionConfig } from "../../src/vision/config.js";
import {
  createThreadDetector,
  type DetectorThread,
  detectorModel,
  loadPersonDetector,
} from "../../src/vision/detector.js";
import { type DetectorPort, serveDetector } from "../../src/vision/detector-host.js";
import type { FaceModels } from "../../src/vision/faces.js";
import { encodeJpeg } from "../../src/vision/image.js";
import { models } from "../../src/vision/models.js";
import type { FloatTensor, ModelRunner } from "../../src/vision/onnx.js";
import { gradientImage, solidImage } from "./fixtures.js";

function fakeRunner(personLogit: number, catLogit = -10) {
  const inputs: FloatTensor[] = [];
  let closed = false;
  const runner: ModelRunner = {
    async run(input) {
      inputs.push(input);
      const data = new Float32Array(300 * 91).fill(-10);
      data[42 * 91 + 1] = personLogit;
      // Slot 17 is a cat.
      data[7 * 91 + 17] = catLogit;
      return { logits: { data, dims: [1, 300, 91] } };
    },
    async close() {
      closed = true;
    },
  };
  return { runner, inputs, isClosed: () => closed };
}

const frame = encodeJpeg(gradientImage(160, 120), 80);

describe("loadPersonDetector", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-detector-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("asks for setup when the model is missing", async () => {
    const { detector } = parseVisionConfig({});
    await expect(loadPersonDetector(detector, { home })).rejects.toThrow(/not installed/);
  });

  it("picks the model file from the config", () => {
    expect(detectorModel(parseVisionConfig({}).detector)).toBe(models["rf-detr-nano-int8"]);
    const fp32 = parseVisionConfig({ detector: { provider: "rf-detr-nano", model: "fp32" } });
    expect(detectorModel(fp32.detector)).toBe(models["rf-detr-nano"]);
  });
});

/** A detector thread served in this thread over a message channel, as a worker would be. */
/** Waits for `done` without touching the clock, which a test may have faked. */
async function until(done: () => boolean) {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
}

function channelThread(
  runner: ModelRunner | (() => Promise<ModelRunner>),
  loadFaces?: () => Promise<FaceModels>,
  now?: () => number,
) {
  const { port1, port2 } = new MessageChannel();
  const events = new EventEmitter();
  serveDetector(
    port2 as unknown as DetectorPort,
    typeof runner === "function" ? runner : async () => runner,
    loadFaces,
    now,
  );
  const thread: DetectorThread = {
    postMessage: (message) => port1.postMessage(message),
    on: ((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "message") port1.on("message", handler);
      else events.on(event, handler);
    }) as DetectorThread["on"],
    terminate: async () => {
      port1.close();
      port2.close();
      events.emit("exit", 1);
      return 1;
    },
  };
  return { thread, crash: (error: Error) => events.emit("error", error) };
}

describe("createThreadDetector", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks frames in the detector thread and hands back the score, things and brightness", async () => {
    const fake = fakeRunner(3, 2);
    const { thread } = channelThread(fake.runner);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    const result = await detector.detect(frame);
    expect(result.person).toBe(true);
    expect(result.score).toBeCloseTo(1 / (1 + Math.exp(-3)), 6);
    expect(result.brightness).toBeGreaterThan(0);
    expect(result.objects).toEqual([
      { name: "cat", scores: [expect.closeTo(1 / (1 + Math.exp(-2)), 6)] },
    ]);
    expect(fake.inputs[0]?.dims).toEqual([1, 3, 384, 384]);
    await detector.close();
    expect(fake.isClosed()).toBe(true);
  });

  it("fails to start when the model doesn't load", async () => {
    const { thread } = channelThread(async () => {
      throw new Error("bad model");
    });
    await expect(createThreadDetector({ start: () => thread, threshold: 0.5 })).rejects.toThrow(
      "bad model",
    );
  });

  it("passes on a frame that can't be checked", async () => {
    const { thread } = channelThread(fakeRunner(0).runner);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    await expect(detector.detect(Uint8Array.from([1, 2, 3]))).rejects.toThrow();
    await detector.close();
  });

  it("starts a thread that died again, but not straight away", async () => {
    let time = 0;
    const threads = [channelThread(fakeRunner(3).runner), channelThread(fakeRunner(3).runner)];
    let started = 0;
    const detector = await createThreadDetector({
      start: () => (threads[started++] as ReturnType<typeof channelThread>).thread,
      threshold: 0.5,
      now: () => time,
    });
    threads[0]?.crash(new Error("crashed"));
    await expect(detector.detect(frame)).rejects.toThrow("starts again shortly");
    time += 10_000;
    expect((await detector.detect(frame)).person).toBe(true);
    expect(started).toBe(2);
    await detector.close();
  });

  it("fails a check waiting for a thread that is starting again when it is closed", async () => {
    // The close wait's clock is faked and never moves: a thread that ended needs no wait.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let time = 0;
    const threads = [
      channelThread(fakeRunner(3).runner),
      channelThread(async () => {
        throw new Error("the model file is gone");
      }),
    ];
    let started = 0;
    const detector = await createThreadDetector({
      start: () => (threads[started++] as ReturnType<typeof channelThread>).thread,
      threshold: 0.5,
      now: () => time,
    });
    threads[0]?.crash(new Error("crashed"));
    time += 10_000;
    // Varys stops while the new thread is still loading its model.
    const failed = expect(detector.detect(frame)).rejects.toThrow("closed");
    await detector.close();
    await failed;
  });

  it("stops a thread that stops answering and starts a fresh one", async () => {
    // Only the watchdog's clock is faked; the thread's messages still travel for real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let time = 0;
    let stuck = true;
    let terminated = 0;
    const fresh = fakeRunner(3).runner;
    let asked = 0;
    const hanging: ModelRunner = {
      run: (input) => {
        asked += 1;
        return stuck ? new Promise(() => {}) : fresh.run(input);
      },
      close: async () => {},
    };
    const threads = [channelThread(hanging), channelThread(fresh)];
    let started = 0;
    const detector = await createThreadDetector({
      start: () => {
        const { thread } = threads[started++] as ReturnType<typeof channelThread>;
        return {
          ...thread,
          terminate: () => {
            terminated += 1;
            return thread.terminate();
          },
        };
      },
      threshold: 0.5,
      now: () => time,
      stuckMs: 50,
    });
    // Frames keep coming while it hangs; they don't keep it from counting as stuck.
    const first = detector.detect(frame);
    const failed = expect(first).rejects.toThrow("stopped answering");
    await until(() => asked === 1);
    vi.advanceTimersByTime(30);
    const second = detector.detect(frame);
    await until(() => asked === 2);
    vi.advanceTimersByTime(20);
    await failed;
    await expect(second).rejects.toThrow("stopped answering");
    expect(terminated).toBe(1);
    stuck = false;
    time += 10_000;
    expect((await detector.detect(frame)).person).toBe(true);
    expect(started).toBe(2);
    await detector.close();
  });

  it("hands back the faces in view when someone may be there", async () => {
    const outputs: Record<string, FloatTensor> = {};
    for (const stride of [8, 16, 32]) {
      const cells = (640 / stride) ** 2;
      outputs[`cls_${stride}`] = { data: new Float32Array(cells), dims: [1, cells, 1] };
      outputs[`obj_${stride}`] = { data: new Float32Array(cells), dims: [1, cells, 1] };
      outputs[`bbox_${stride}`] = { data: new Float32Array(cells * 4), dims: [1, cells, 4] };
      outputs[`kps_${stride}`] = { data: new Float32Array(cells * 10), dims: [1, cells, 10] };
    }
    let looked = 0;
    const faceModels: FaceModels = {
      detector: {
        run: async () => {
          looked++;
          return outputs;
        },
        close: async () => {},
      },
      embedder: { run: async () => ({}), close: async () => {} },
    };
    const { thread } = channelThread(fakeRunner(3).runner, async () => faceModels);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    expect((await detector.detect(frame)).faces).toEqual([]);
    await detector.close();

    // Nobody in view: no face check.
    const empty = channelThread(fakeRunner(-5).runner, async () => faceModels);
    const quiet = await createThreadDetector({ start: () => empty.thread, threshold: 0.5 });
    expect((await quiet.detect(frame)).faces).toBeUndefined();
    expect(looked).toBe(1);
    await quiet.close();
  });

  it("keeps checking for people when the face models don't load", async () => {
    const off: string[] = [];
    const { thread } = channelThread(fakeRunner(3).runner, async () => {
      throw new Error("no face model");
    });
    const detector = await createThreadDetector({
      start: () => thread,
      threshold: 0.5,
      onFacesOff: (why) => off.push(why),
    });
    expect(off).toEqual(["no face model"]);
    const result = await detector.detect(frame);
    expect(result.person).toBe(true);
    expect(result.faces).toBeUndefined();
    await detector.close();
  });
});

describe("a still, empty room", () => {
  const room = encodeJpeg(gradientImage(320, 180), 80);
  // Someone dark walking into the left of the view.
  const entered = (() => {
    const image = gradientImage(320, 180);
    for (let y = 40; y < 180; y++) image.data.fill(20, (y * 320 + 20) * 3, (y * 320 + 70) * 3);
    return encodeJpeg(image, 80);
  })();

  it("isn't checked again by the model while nothing moves, until a while has passed", async () => {
    let time = 0;
    const fake = fakeRunner(-5, 2);
    const { thread } = channelThread(fake.runner, undefined, () => time);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    const first = await detector.detect(room, "kitchen");
    time += 1000;
    const again = await detector.detect(room, "kitchen");
    expect(fake.inputs).toHaveLength(1);
    // The same answer, things in view and all, with the brightness measured afresh.
    expect(again).toEqual(first);
    time += 10_000;
    await detector.detect(room, "kitchen");
    expect(fake.inputs).toHaveLength(2);
    await detector.close();
  });

  it("is checked as soon as something moves, and every frame while someone is in view", async () => {
    let personLogit = -5;
    let checks = 0;
    const runner: ModelRunner = {
      async run(input) {
        checks += 1;
        const outputs = await fakeRunner(personLogit).runner.run(input);
        return outputs;
      },
      close: async () => {},
    };
    const { thread } = channelThread(runner);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    await detector.detect(room, "kitchen");
    personLogit = 3;
    expect((await detector.detect(entered, "kitchen")).person).toBe(true);
    expect((await detector.detect(entered, "kitchen")).person).toBe(true);
    expect(checks).toBe(3);
    await detector.close();
  });

  it("is told apart from another camera's view, and from frames that don't say whose", async () => {
    const fake = fakeRunner(-5);
    const { thread } = channelThread(fake.runner);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    await detector.detect(room, "kitchen");
    await detector.detect(entered, "hall");
    await detector.detect(room, "kitchen");
    await detector.detect(room);
    await detector.detect(room);
    expect(fake.inputs).toHaveLength(4);
    await detector.close();
  });

  it("is checked again when the light changes", async () => {
    const fake = fakeRunner(-5);
    const { thread } = channelThread(fake.runner);
    const detector = await createThreadDetector({ start: () => thread, threshold: 0.5 });
    await detector.detect(encodeJpeg(solidImage(320, 180, [30, 30, 30]), 80), "kitchen");
    await detector.detect(encodeJpeg(solidImage(320, 180, [90, 90, 90]), 80), "kitchen");
    expect(fake.inputs).toHaveLength(2);
    await detector.close();
  });
});
