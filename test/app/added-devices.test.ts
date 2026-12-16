import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followAddedDevices } from "../../src/app/added-devices.js";
import type { AddedDevices } from "../../src/sensors/device-kinds.js";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "varys-follow-"));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/**
 * Writes config.json and makes sure its time stamp moves on, as a later edit's would. The file is
 * replaced in one step, so a check between the write's truncate and its data never sees it empty.
 */
let edits = 0;
async function write(path: string, config: unknown) {
  edits += 1;
  const next = `${path}.next`;
  await writeFile(next, `${JSON.stringify(config)}\n${" ".repeat(edits)}`);
  await rename(next, path);
}

describe("following the devices config.json adds", () => {
  it("uses a device added while Varys runs, and lets go of one taken out", async () => {
    const path = join(folder, "config.json");
    await write(path, {});
    const applied: AddedDevices[] = [];
    const lines: string[] = [];
    const stop = followAddedDevices({
      path,
      current: { cameras: [], programs: [] },
      apply: (added) => applied.push(added),
      log: (line) => lines.push(line),
      everyMs: 20,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(applied).toEqual([]);
    await write(path, { cameras: [{ name: "Porch", url: "rtsp://cam/1" }] });
    await expect.poll(() => applied.length).toBe(1);
    expect(applied[0]?.cameras).toEqual([{ name: "Porch", url: "rtsp://cam/1" }]);
    expect(lines).toEqual(["config.json added Porch"]);
    // A change elsewhere in the file leaves the devices alone.
    await write(path, {
      cameras: [{ name: "Porch", url: "rtsp://cam/1" }],
      findSpeakers: false,
      findCameras: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(applied).toHaveLength(1);
    await write(path, {});
    await expect.poll(() => applied.length).toBe(2);
    expect(lines.at(-1)).toBe("config.json took out Porch");
    stop();
  });

  it("keeps the devices as they were while the file has a mistake, and says so once", async () => {
    const path = join(folder, "config.json");
    await write(path, {});
    const applied: AddedDevices[] = [];
    const lines: string[] = [];
    const stop = followAddedDevices({
      path,
      current: { cameras: [], programs: [] },
      apply: (added) => applied.push(added),
      log: (line) => lines.push(line),
      everyMs: 20,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await writeFile(path, '{ "cameras": [ { "name": "Porch" ');
    await expect.poll(() => lines.length).toBe(1);
    expect(lines[0]).toMatch(/^config\.json has a mistake, so its devices stay as they were/);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(lines).toHaveLength(1);
    expect(applied).toEqual([]);
    await write(path, { cameras: [{ name: "Porch", url: "rtsp://cam/1" }] });
    await expect.poll(() => applied.length).toBe(1);
    stop();
  });

  it("uses a device added after Varys read config.json, while it was still starting", async () => {
    const path = join(folder, "config.json");
    // Varys read config.json with no devices; `varys camera on` added one before it followed it.
    await write(path, { webcams: [{ name: "Computer camera" }] });
    const applied: AddedDevices[] = [];
    const stop = followAddedDevices({
      path,
      current: { cameras: [], programs: [] },
      apply: (added) => applied.push(added),
      log: () => {},
      everyMs: 20,
    });
    try {
      await expect.poll(() => applied.at(-1)?.webcams).toEqual([{ name: "Computer camera" }]);
    } finally {
      stop();
    }
  });
});
