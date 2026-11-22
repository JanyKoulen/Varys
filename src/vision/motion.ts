import type { RgbImage } from "./image.js";

// Whether anything in view moved between two frames, cheaply, so the person check can skip a
// still, empty room. Frigate does the same: motion decides when its object detector runs at all
// (https://docs.frigate.video/configuration/motion_detection), and an object that stays put is
// only checked again now and then (its `detect.stationary.interval`). Unlike key-frames.ts's
// thumbnails, which measure how much a view changes over a watch and ignore the light, these
// are finer, and a light switched on counts: the detector should look again then.

/** A frame shrunk to a small grey picture, each cell the mean brightness of its block. */
export interface GreyCells {
  width: number;
  height: number;
  cells: Uint8Array;
}

/**
 * About this many cells down the frame: 45 for a phone's 640 x 360 frame, as fine as the
 * 100-pixel-high picture Frigate looks for motion in. Averaging a block evens out the noise
 * a camera adds to every frame, as Frigate's blur does.
 */
const rows = 45;
/** A cell this much brighter or darker (0 to 255) has changed; Frigate's default is 30. */
const cellChange = 15;
/** This many changed cells is something moving, rather than noise or a JPEG artefact. */
const changedCells = 3;

export function greyCells(image: RgbImage): GreyCells {
  const block = Math.max(1, Math.floor(image.height / rows));
  const width = Math.max(1, Math.floor(image.width / block));
  const height = Math.max(1, Math.floor(image.height / block));
  const sums = new Uint32Array(width * height);
  for (let y = 0; y < height * block; y++) {
    const row = Math.floor(y / block) * width;
    let p = y * image.width * 3;
    for (let x = 0; x < width * block; x++, p += 3) {
      // Integer luma, close to 0.299 R + 0.587 G + 0.114 B.
      const luma =
        77 * (image.data[p] as number) +
        150 * (image.data[p + 1] as number) +
        29 * (image.data[p + 2] as number);
      sums[row + Math.floor(x / block)] = (sums[row + Math.floor(x / block)] as number) + luma;
    }
  }
  const area = block * block * 256;
  const cells = new Uint8Array(width * height);
  for (let i = 0; i < cells.length; i++) cells[i] = Math.round((sums[i] as number) / area);
  return { width, height, cells };
}

/** Whether enough of the picture changed between the two to be something moving. */
export function moved(before: GreyCells, after: GreyCells): boolean {
  if (before.width !== after.width || before.height !== after.height) return true;
  let changed = 0;
  for (let i = 0; i < after.cells.length; i++) {
    if (Math.abs((after.cells[i] as number) - (before.cells[i] as number)) >= cellChange) {
      changed += 1;
      if (changed >= changedCells) return true;
    }
  }
  return false;
}
