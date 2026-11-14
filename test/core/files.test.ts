import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exists, writePrivateFile, writePrivateFileSync } from "../../src/core/files.js";

describe("writePrivateFile", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-files-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it.each([
    ["writePrivateFile", writePrivateFile],
    ["writePrivateFileSync", writePrivateFileSync],
  ])("%s replaces the file whole and leaves nothing beside it", async (_name, write) => {
    const file = join(folder, "state.json");
    await writeFile(file, "old");
    await write(file, "new\n");
    expect(await readFile(file, "utf8")).toBe("new\n");
    expect(await readdir(folder)).toEqual(["state.json"]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("gives up without leaving a temporary file when it can't write", async () => {
    const file = join(folder, "state.json");
    // A folder in the file's place can't be replaced by a file.
    await mkdir(file);
    await expect(writePrivateFile(file, "x")).rejects.toThrow();
    expect(() => writePrivateFileSync(file, "x")).toThrow();
    expect(await readdir(folder)).toEqual(["state.json"]);
  });

  it("fails when the folder doesn't exist", async () => {
    await expect(writePrivateFile(join(folder, "missing", "state.json"), "x")).rejects.toThrow();
  });
});

describe("exists", () => {
  it("says whether a file or folder is there", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-exists-"));
    try {
      expect(await exists(folder)).toBe(true);
      expect(await exists(join(folder, "config.json"))).toBe(false);
      await writeFile(join(folder, "config.json"), "{}");
      expect(await exists(join(folder, "config.json"))).toBe(true);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
