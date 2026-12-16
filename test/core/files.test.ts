import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exists,
  removeFilesBefore,
  writePrivateFile,
  writePrivateFileSync,
} from "../../src/core/files.js";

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

  it.skipIf(process.platform === "win32").each([
    ["writePrivateFile", writePrivateFile],
    ["writePrivateFileSync", writePrivateFileSync],
  ])("%s writes a linked file where it really is, so the link stays", async (_name, write) => {
    await mkdir(join(folder, "dotfiles"));
    const real = join(folder, "dotfiles", "settings.json");
    await writeFile(real, "old");
    const link = join(folder, "settings.json");
    await symlink(real, link);
    await write(link, "new\n");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, "utf8")).toBe("new\n");
    expect((await stat(real)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(folder, "dotfiles"))).toEqual(["settings.json"]);
  });

  it.each([
    ["writePrivateFile", writePrivateFile],
    ["writePrivateFileSync", writePrivateFileSync],
  ])("%s replaces a file another program has open, once it is done", async (_name, write) => {
    const file = join(folder, "state.json");
    await writeFile(file, "old");
    // On Windows the rename fails while the other program has the file open.
    const reader = spawn(
      process.execPath,
      [
        "-e",
        "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); " +
          "console.log('open'); setTimeout(() => fs.closeSync(fd), 200);",
        file,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const closed = once(reader, "exit");
    await once(reader.stdout, "data");
    await write(file, "new\n");
    await closed;
    expect(await readFile(file, "utf8")).toBe("new\n");
    expect(await readdir(folder)).toEqual(["state.json"]);
  });

  it("puts the new contents on the disk before the file is replaced", async () => {
    const file = join(folder, "state.json");
    await writeFile(file, "old");
    const probe = await open(join(folder, "probe"), "w");
    await probe.close();
    await rm(join(folder, "probe"));
    const handles = Object.getPrototypeOf(probe) as { sync(): Promise<void> };
    const flush = handles.sync;
    /** What the file held when the new contents were put on the disk. */
    const before: string[] = [];
    const sync = vi.spyOn(handles, "sync").mockImplementation(async function (this: unknown) {
      before.push(await readFile(file, "utf8"));
      return flush.call(this);
    });
    try {
      await writePrivateFile(file, "new\n");
      expect(before).toEqual(["old"]);
      expect(await readdir(folder)).toEqual(["state.json"]);
      expect(await readFile(file, "utf8")).toBe("new\n");
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      sync.mockRestore();
    }
  });

  it("gives up without leaving a temporary file when it can't write", async () => {
    const file = join(folder, "state.json");
    // A folder in the file's place can't be replaced by a file.
    await mkdir(file);
    const began = Date.now();
    await expect(writePrivateFile(file, "x")).rejects.toThrow();
    expect(() => writePrivateFileSync(file, "x")).toThrow();
    // At once: on Windows a folder refuses the rename as a file open elsewhere does, but it stays.
    expect(Date.now() - began).toBeLessThan(1000);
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

describe("removeFilesBefore", () => {
  it("deletes only the matching files that sort before the cutoff", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-prune-"));
    try {
      const names = [
        "trace-2026-11-01.log",
        "trace-2026-11-02.log",
        "trace-2026-11-03.log",
        "trace-2026-11-01.txt",
        "notes-2026-11-01.log",
      ];
      for (const name of names) await writeFile(join(folder, name), "");
      removeFilesBefore(folder, { prefix: "trace-", suffix: ".log" }, "trace-2026-11-03.log");
      expect((await readdir(folder)).sort()).toEqual([
        "notes-2026-11-01.log",
        "trace-2026-11-01.txt",
        "trace-2026-11-03.log",
      ]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
