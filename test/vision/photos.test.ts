import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameSource, Photo } from "../../src/core/providers.js";
import { jpegSize } from "../../src/sensors/jpeg-size.js";
import { encodeJpeg } from "../../src/vision/image.js";
import { photoName, takePhoto, takeStill } from "../../src/vision/photos.js";
import { gradientImage } from "./fixtures.js";

const photo = encodeJpeg(gradientImage(400, 300), 90);
const preview = encodeJpeg(gradientImage(100, 75), 80);
const liveFrame = encodeJpeg(gradientImage(64, 36), 70);
// Larger than a still or a preview is shown; encoded once, as that is slow.
const large = encodeJpeg(gradientImage(2000, 1500), 80);
const at = new Date(2026, 10, 12, 19, 57, 16);

function camera(takePhoto?: () => Promise<Photo | undefined>): FrameSource {
  return {
    latestFrame: async () => liveFrame,
    ...(takePhoto === undefined ? {} : { takePhoto }),
  };
}

let folder: string;

beforeEach(async () => {
  folder = join(await mkdtemp(join(tmpdir(), "varys-photos-")), "Pictures", "Varys");
});

afterEach(async () => {
  await rm(join(folder, "..", ".."), { recursive: true, force: true });
});

describe("takePhoto", () => {
  it("saves the camera's full-quality photo as a file only the user can read", async () => {
    const asked: string[] = [];
    const frames: FrameSource = {
      latestFrame: async () => liveFrame,
      async takePhoto(id) {
        asked.push(id);
        return { jpeg: photo, preview };
      },
    };
    const saved = await takePhoto({ frames, camera: "phone", folder, now: () => at });
    expect(asked).toEqual(["phone"]);
    expect(saved).toEqual({
      path: join(folder, "2026-11-12_19-57-16.jpg"),
      width: 400,
      height: 300,
      preview,
    });
    expect(new Uint8Array(await readFile(saved.path))).toEqual(photo);
    if (process.platform !== "win32") expect((await stat(saved.path)).mode & 0o777).toBe(0o600);
  });

  it("keeps two photos taken in the same second", async () => {
    const frames = camera(async () => ({ jpeg: photo, preview }));
    await takePhoto({ frames, camera: "phone", folder, now: () => at });
    const second = await takePhoto({ frames, camera: "phone", folder, now: () => at });
    expect(second.path).toBe(join(folder, "2026-11-12_19-57-16_2.jpg"));
    expect((await readdir(folder)).sort()).toEqual([
      "2026-11-12_19-57-16.jpg",
      "2026-11-12_19-57-16_2.jpg",
    ]);
  });

  it("saves the live frame, and says so, when the camera can't take photos", async () => {
    for (const frames of [camera(), camera(async () => undefined)]) {
      const saved = await takePhoto({ frames, camera: "door", folder, now: () => new Date() });
      expect(saved).toMatchObject({
        width: 64,
        height: 36,
        preview: liveFrame,
        instead: "This camera only sends small live frames, so this is its live picture.",
      });
      expect(new Uint8Array(await readFile(saved.path))).toEqual(liveFrame);
    }
  });

  it("saves the live frame, and says why, when the photo failed", async () => {
    const lines: string[] = [];
    const frames = camera(async () => {
      throw new Error("Device phone didn't send its photo in time");
    });
    const saved = await takePhoto({
      frames,
      camera: "phone",
      folder,
      now: () => at,
      log: (line) => lines.push(line),
    });
    expect(saved.instead).toBe(
      "The camera couldn't take a full-quality photo (Device phone didn't send its photo in time), so this is its live picture.",
    );
    expect(new Uint8Array(await readFile(saved.path))).toEqual(liveFrame);
    expect(lines).toEqual(["could not take a photo: Device phone didn't send its photo in time"]);
  });

  it("fails when there is no picture at all", async () => {
    const frames: FrameSource = {
      latestFrame: async () => {
        throw new Error("Device phone has not sent a frame yet");
      },
    };
    await expect(takePhoto({ frames, camera: "phone", folder })).rejects.toThrow(
      "has not sent a frame yet",
    );
  });

  it("makes a preview that is too large to look at smaller", async () => {
    const frames = camera(async () => ({ jpeg: large, preview: large }));
    const saved = await takePhoto({ frames, camera: "phone", folder, now: () => at });
    expect(jpegSize(saved.preview)).toEqual({ width: 1024, height: 768 });
    expect(new Uint8Array(await readFile(saved.path))).toEqual(large);
  });
});

describe("photoName", () => {
  it("names a photo by when it was taken, without spaces or colons", () => {
    expect(photoName(new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02_03-04-05");
  });
});

describe("takeStill", () => {
  it("shows the camera's full-quality still and saves nothing", async () => {
    const still = await takeStill(
      camera(async () => ({ jpeg: photo, preview })),
      "phone",
    );
    expect(still).toEqual({ jpeg: photo });
    await expect(readdir(folder)).rejects.toThrow();
  });

  it("makes a very large still small enough to show, still big enough to read", async () => {
    const still = await takeStill(
      camera(async () => ({ jpeg: large, preview })),
      "phone",
    );
    expect(jpegSize(still.jpeg)).toEqual({ width: 1600, height: 1200 });
  });

  it("gives the live frame, and says so, when the camera can't take a still", async () => {
    expect(await takeStill(camera(), "phone")).toEqual({
      jpeg: liveFrame,
      note: "This is the camera's live picture: it only sends small live frames.",
    });
    const lines: string[] = [];
    const failed = await takeStill(
      camera(async () => {
        throw new Error("timed out");
      }),
      "phone",
      (line) => lines.push(line),
    );
    expect(failed.note).toBe(
      "This is the camera's live picture: it couldn't take a sharp one (timed out).",
    );
    expect(lines).toEqual(["could not take a still: timed out"]);
  });
});
