import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameSource } from "../../src/core/providers.js";
import {
  attachFrame,
  downscaleJpeg,
  framesFolder,
  removeLeftoverFrames,
  removeOldPictures,
  withAttachedFrame,
} from "../../src/vision/capture.js";
import { parseVisionConfig } from "../../src/vision/config.js";
import { decodeJpeg, encodeJpeg } from "../../src/vision/image.js";
import { gradientImage } from "./fixtures.js";

/** Runs once just before the next file is written, as another run could in between. */
const beforeWrite = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      const run = beforeWrite.run;
      beforeWrite.run = undefined;
      await run?.();
      return fs.writeFile(...args);
    },
  };
});

const look = parseVisionConfig({}).look;
const cameraFrame = encodeJpeg(gradientImage(1600, 900), 90);
const frames: FrameSource = { latestFrame: async () => cameraFrame };

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "varys-work-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("downscaleJpeg", () => {
  it("fits the longest side within the limit", () => {
    const result = downscaleJpeg(encodeJpeg(gradientImage(400, 300), 90), 200, 80);
    expect([result.width, result.height]).toEqual([200, 150]);
    const decoded = decodeJpeg(result.jpeg);
    expect([decoded.width, decoded.height]).toEqual([200, 150]);
  });

  it("keeps small frames at their size", () => {
    const result = downscaleJpeg(encodeJpeg(gradientImage(120, 90), 90), 1024, 80);
    expect([result.width, result.height]).toEqual([120, 90]);
  });
});

describe("attachFrame", () => {
  it("saves a downscaled frame in the working folder until released", async () => {
    const { frame, release } = await attachFrame(look, { frames, deviceId: "desk", workDir });
    expect(frame.kind).toBe("file");
    expect([frame.width, frame.height]).toEqual([1024, 576]);
    expect(frame.path).toBe(join(workDir, frame.relativePath));
    expect(frame.relativePath).toMatch(/^varys-frames\/frame-[0-9a-f-]{36}\.jpg$/);
    const saved = decodeJpeg(new Uint8Array(await readFile(frame.path)));
    expect([saved.width, saved.height]).toEqual([1024, 576]);
    if (process.platform !== "win32") {
      expect((await stat(frame.path)).mode & 0o777).toBe(0o600);
    }

    await release();
    expect(await readdir(workDir)).toEqual([]);
  });

  it("uses a unique file per run and keeps other runs' frames", async () => {
    const first = await attachFrame(look, { frames, deviceId: "desk", workDir });
    const second = await attachFrame(look, { frames, deviceId: "door", workDir });
    expect(first.frame.path).not.toBe(second.frame.path);
    await first.release();
    expect(await readdir(join(workDir, framesFolder))).toHaveLength(1);
    await second.release();
    expect(await readdir(workDir)).toEqual([]);
  });

  it("saves the frame when another run lets go of its own at the same moment", async () => {
    const first = await attachFrame(look, { frames, deviceId: "desk", workDir });
    // The other run ends, taking the emptied folder with it, just before this frame is written.
    beforeWrite.run = () => first.release();
    const second = await attachFrame(look, { frames, deviceId: "door", workDir });
    expect((await readFile(second.frame.path)).length).toBeGreaterThan(0);
    await second.release();
    expect(await readdir(workDir)).toEqual([]);
  });

  it("passes on the error when the camera has no frame", async () => {
    const none: FrameSource = {
      latestFrame: async (deviceId) => {
        throw new Error(`no frame from device ${deviceId}`);
      },
    };
    await expect(attachFrame(look, { frames: none, deviceId: "desk", workDir })).rejects.toThrow(
      /no frame from device desk/,
    );
    expect(await readdir(workDir)).toEqual([]);
  });

  it("honours the configured size", async () => {
    const small = parseVisionConfig({ look: { provider: "agent", maxSize: 320 } }).look;
    const { frame, release } = await attachFrame(small, { frames, deviceId: "desk", workDir });
    expect([frame.width, frame.height]).toEqual([320, 180]);
    await release();
  });
});

describe("withAttachedFrame", () => {
  it("removes the frame after the run", async () => {
    const result = await withAttachedFrame(
      look,
      { frames, deviceId: "desk", workDir },
      async (f) => {
        expect((await stat(f.path)).isFile()).toBe(true);
        return "done";
      },
    );
    expect(result).toBe("done");
    expect(await readdir(workDir)).toEqual([]);
  });

  it("removes the frame when the run fails", async () => {
    await expect(
      withAttachedFrame(look, { frames, deviceId: "desk", workDir }, async () => {
        throw new Error("agent failed");
      }),
    ).rejects.toThrow("agent failed");
    expect(await readdir(workDir)).toEqual([]);
  });
});

describe("removeLeftoverFrames", () => {
  it("clears frames from interrupted runs", async () => {
    await mkdir(join(workDir, framesFolder));
    await writeFile(join(workDir, framesFolder, "frame-old.jpg"), "stale");
    expect(await removeLeftoverFrames(workDir)).toBe(1);
    expect(await readdir(workDir)).toEqual([]);
    expect(await removeLeftoverFrames(workDir)).toBe(0);
  });
});

describe("removeOldPictures", () => {
  it("removes pictures taken for agents over an hour ago, and keeps the rest", async () => {
    const dir = join(workDir, ".frames");
    await mkdir(dir);
    const now = Date.now();
    const hoursAgo = (hours: number) => new Date(now - hours * 60 * 60_000);
    for (const [name, at] of [
      ["look-old.jpg", hoursAgo(2)],
      ["watch-old-1.jpg", hoursAgo(26)],
      ["look-new.jpg", hoursAgo(0.5)],
      ["notes.txt", hoursAgo(48)],
    ] as const) {
      await writeFile(join(dir, name), "x");
      await utimes(join(dir, name), at, at);
    }
    expect(await removeOldPictures(dir, now)).toBe(2);
    expect((await readdir(dir)).sort()).toEqual(["look-new.jpg", "notes.txt"]);
    expect(await removeOldPictures(join(workDir, "missing"), now)).toBe(0);
  });
});
