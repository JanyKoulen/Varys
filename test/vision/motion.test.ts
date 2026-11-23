import { describe, expect, it } from "vitest";
import { decodeJpeg, encodeJpeg, type RgbImage } from "../../src/vision/image.js";
import { greyCells, moved } from "../../src/vision/motion.js";
import { gradientImage } from "./fixtures.js";

/** A seeded room with a camera's noise on every pixel, as a phone sends it. */
function noisyRoom(seed: number, noise: number, width = 640, height = 360): RgbImage {
  const image = gradientImage(width, height);
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  for (let i = 0; i < image.data.length; i++) {
    // Roughly normal: the sum of three uniforms.
    const n = (random() + random() + random() - 1.5) * 2 * noise;
    image.data[i] = Math.max(0, Math.min(255, Math.round((image.data[i] as number) + n)));
  }
  return image;
}

/** Through JPEG and back, as frames reach the detector. */
const asSent = (image: RgbImage) => decodeJpeg(encodeJpeg(image, 70));

function withFigure(image: RgbImage, x: number, y: number, width: number, height: number) {
  const copy = { ...image, data: Uint8Array.from(image.data) };
  for (let row = y; row < y + height; row++) {
    copy.data.fill(15, (row * image.width + x) * 3, (row * image.width + x + width) * 3);
  }
  return copy;
}

describe("moved", () => {
  it("sees no movement in a camera's noise, even a dim room's", () => {
    for (const noise of [3, 10]) {
      const before = greyCells(asSent(noisyRoom(1, noise)));
      // Each frame goes through JPEG and back, which is slow: a few frames are enough.
      for (let seed = 2; seed < 7; seed++) {
        expect(moved(before, greyCells(asSent(noisyRoom(seed, noise))))).toBe(false);
      }
    }
  }, 15_000);

  it("sees someone come into view, even small and far away", () => {
    const room = noisyRoom(1, 5);
    const before = greyCells(asSent(room));
    // A person about a tenth of the picture high.
    const after = greyCells(asSent(withFigure(noisyRoom(2, 5), 300, 200, 14, 36)));
    expect(moved(before, after)).toBe(true);
  });

  it("sees the light change, and a picture of another size", () => {
    const room = noisyRoom(1, 3);
    const darker = { ...room, data: room.data.map((value) => Math.max(0, value - 30)) };
    expect(moved(greyCells(room), greyCells(darker))).toBe(true);
    expect(moved(greyCells(room), greyCells(noisyRoom(1, 3, 640, 480)))).toBe(true);
  });
});

describe("greyCells", () => {
  it("shrinks a frame to about 45 cells high, each its block's mean grey", () => {
    const picture = greyCells(gradientImage(640, 360));
    expect([picture.width, picture.height]).toEqual([80, 45]);
    const tiny = greyCells({
      width: 2,
      height: 1,
      data: Uint8Array.from([255, 255, 255, 0, 0, 0]),
    });
    expect([...tiny.cells]).toEqual([255, 0]);
  });
});
