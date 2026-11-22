import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isFirstRun,
  markSetupFinished,
  markSetupUnfinished,
} from "../../../src/cli/wizard/first-run.js";

const notRunning = { sensors: () => Promise.reject(new Error("not running")) };
const running = { sensors: () => Promise.resolve({}) } as unknown as typeof notRunning;

describe("isFirstRun", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-first-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("is the first run with no config and no Varys running", async () => {
    expect(await isFirstRun({ home, config: join(home, "config.json") }, notRunning)).toBe(true);
  });

  it("isn't once there is a config", async () => {
    const config = join(home, "config.json");
    await writeFile(config, "{}\n");
    expect(await isFirstRun({ home, config }, notRunning)).toBe(false);
  });

  it("still is while the first setup hasn't reached its end", async () => {
    const config = join(home, "config.json");
    await writeFile(config, "{}\n");
    await markSetupUnfinished({ home });
    expect(await isFirstRun({ home, config }, notRunning)).toBe(true);
    await markSetupFinished({ home });
    expect(await isFirstRun({ home, config }, notRunning)).toBe(false);
  });

  it("isn't while Varys runs, even without a config", async () => {
    expect(await isFirstRun({ home, config: join(home, "config.json") }, running)).toBe(false);
  });
});
