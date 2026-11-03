import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isFirstRun } from "../../../src/cli/wizard/first-run.js";

const notRunning = { sensors: () => Promise.reject(new Error("not running")) };
const running = { sensors: () => Promise.resolve({}) } as unknown as typeof notRunning;

describe("isFirstRun", () => {
  it("is the first run with no config and no Varys running", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-first-"));
    expect(await isFirstRun({ config: join(home, "config.json") }, notRunning)).toBe(true);
  });

  it("isn't once there is a config", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-first-"));
    const config = join(home, "config.json");
    await writeFile(config, "{}\n");
    expect(await isFirstRun({ config }, notRunning)).toBe(false);
  });

  it("isn't while Varys runs, even without a config", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-first-"));
    expect(await isFirstRun({ config: join(home, "config.json") }, running)).toBe(false);
  });
});
