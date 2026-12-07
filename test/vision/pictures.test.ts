import { EventEmitter } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { jpegSize } from "../../src/sensors/jpeg-size.js";
import { decodeJpeg, encodeJpeg } from "../../src/vision/image.js";
import { thumbnail } from "../../src/vision/key-frames.js";
import { type PicturePort, servePictures } from "../../src/vision/picture-host.js";
import {
  createPictureThread,
  type PictureThread,
  picturesHere,
  sharedPictures,
} from "../../src/vision/pictures.js";

/** A room with a bright box in it. */
function picture(): Uint8Array {
  const width = 160;
  const height = 90;
  const data = new Uint8Array(width * height * 3).fill(70);
  for (let y = 20; y < 50; y++) data.fill(220, (y * width + 40) * 3, (y * width + 90) * 3);
  return encodeJpeg({ width, height, data }, 90);
}

/** A picture thread served in this thread over a message channel, as a worker would be. */
function channelThread() {
  const { port1, port2 } = new MessageChannel();
  const events = new EventEmitter();
  servePictures(port2 as unknown as PicturePort);
  const refs: string[] = [];
  let terminated = 0;
  const stop = () => {
    port1.close();
    port2.close();
    events.emit("exit", 1);
  };
  const thread: PictureThread = {
    postMessage: (message) => port1.postMessage(message),
    on: ((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "message") port1.on("message", handler);
      else events.on(event, handler);
    }) as PictureThread["on"],
    terminate: async () => {
      terminated += 1;
      stop();
      return 1;
    },
    ref: () => refs.push("ref"),
    unref: () => refs.push("unref"),
  };
  return { thread, refs, stop, terminated: () => terminated };
}

describe("looking at pictures in a thread of their own", () => {
  it("makes the same tiny picture there as here", async () => {
    const jpeg = picture();
    const { thread, stop } = channelThread();
    const pictures = createPictureThread(() => thread);
    const there = await pictures.look(jpeg);
    expect(Array.from(there.thumb)).toEqual(Array.from(thumbnail(decodeJpeg(jpeg))));
    expect(await picturesHere.look(jpeg)).toEqual(there);
    stop();
  });

  it("says why a picture doesn't decode", async () => {
    const { thread, stop } = channelThread();
    const pictures = createPictureThread(() => thread);
    await expect(pictures.look(Uint8Array.from([1, 2, 3]))).rejects.toThrow();
    // The thread goes on with the next one.
    await expect(pictures.look(picture())).resolves.toHaveProperty("thumb");
    stop();
  });

  it("keeps Varys running only while it has a picture to look at", async () => {
    const { thread, refs, stop } = channelThread();
    const pictures = createPictureThread(() => thread);
    await Promise.all([pictures.look(picture()), pictures.look(picture())]);
    expect(refs).toEqual(["ref", "ref", "unref"]);
    stop();
  });

  it("fails what a stopped thread was asked, and starts another a little later", async () => {
    const first = channelThread();
    const second = channelThread();
    const threads = [first, second];
    let started = 0;
    let clock = 0;
    const pictures = createPictureThread(() => (threads[started++] as typeof first).thread, {
      restartMs: 5000,
      now: () => clock,
    });
    // The thread stops before it answers.
    const { thread } = first;
    thread.postMessage = () => {};
    const asked = pictures.look(picture());
    first.stop();
    await expect(asked).rejects.toThrow("The picture thread stopped (exit code 1)");
    // A thread that can't start isn't started again for every picture.
    clock = 4999;
    await expect(pictures.look(picture())).rejects.toThrow("it starts again shortly");
    expect(started).toBe(1);
    clock = 5000;
    await expect(pictures.look(picture())).resolves.toHaveProperty("thumb");
    expect(started).toBe(2);
    second.stop();
  });

  it("starts no thread until there is a picture, and stops one left idle", async () => {
    const first = channelThread();
    const second = channelThread();
    const threads = [first, second];
    let started = 0;
    const pictures = createPictureThread(() => (threads[started++] as typeof first).thread, {
      idleMs: 20,
    });
    expect(started).toBe(0);
    await pictures.look(picture());
    // Pictures closer together than that keep the one thread.
    await pictures.look(picture());
    expect(started).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(first.terminated()).toBe(1);
    // Its stopping doesn't count as a thread that died: the next picture starts one at once.
    await expect(pictures.look(picture())).resolves.toHaveProperty("thumb");
    expect(started).toBe(2);
    second.stop();
  });

  it("gives a picture too long for an agent back smaller, and says why one is too big", async () => {
    const { thread, stop } = channelThread();
    const pictures = createPictureThread(() => thread);
    const fit = { side: 80, quality: 80 };
    const { smaller } = await pictures.look(picture(), { fit });
    expect(jpegSize(smaller ?? new Uint8Array())).toEqual({ width: 80, height: 45 });
    // One that fits already is sent as it is.
    expect(await pictures.look(picture(), { fit: { side: 160, quality: 80 } })).not.toHaveProperty(
      "smaller",
    );
    await expect(pictures.look(picture(), { limits: { maxMegapixels: 0.01 } })).rejects.toThrow(
      "the picture is 160 × 90, more than the 0.01 megapixels Varys can look at",
    );
    stop();
  });

  it("makes a photo smaller there, as here", async () => {
    const { thread, stop } = channelThread();
    const pictures = createPictureThread(() => thread);
    const there = await pictures.shrink(picture(), 80, 80);
    expect([there.width, there.height]).toEqual([80, 45]);
    expect(jpegSize(there.jpeg)).toEqual({ width: 80, height: 45 });
    expect(await picturesHere.shrink(picture(), 80, 80)).toEqual(there);
    await expect(pictures.shrink(Uint8Array.from([1, 2, 3]), 80, 80)).rejects.toThrow();
    stop();
  });

  it("looks at pictures here when run from the sources, with no built thread to start", async () => {
    expect(sharedPictures()).toBe(picturesHere);
  });
});
