import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { ensureAgentWorkspace, moveToGeneralFolder } from "../../src/memory/workspace.js";

describe("ensureAgentWorkspace", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-home-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("creates the agent folder with instructions, memory and frames", async () => {
    const paths = varysPaths({ VARYS_HOME: home });
    await ensureAgentWorkspace(paths);

    expect((await stat(paths.memory)).isDirectory()).toBe(true);
    expect((await stat(paths.frames)).isDirectory()).toBe(true);
    expect(await readFile(join(paths.agent, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(await readFile(join(paths.agent, "AGENTS.md"), "utf8")).toContain("memory/recent.md");
  });

  const mode = async (path: string) => (await stat(path)).mode & 0o777;

  it.skipIf(process.platform === "win32")(
    "keeps the profile and pictures for the user's eyes only",
    async () => {
      const paths = varysPaths({ VARYS_HOME: home });
      await ensureAgentWorkspace(paths);

      expect(await mode(join(paths.memory, "profile.md"))).toBe(0o600);
      expect(await mode(paths.memory)).toBe(0o700);
      expect(await mode(paths.frames)).toBe(0o700);
    },
  );

  it.skipIf(process.platform === "win32")(
    "closes a profile an earlier Varys left readable by everyone, keeping what it says",
    async () => {
      const paths = varysPaths({ VARYS_HOME: home });
      await mkdir(paths.memory, { recursive: true, mode: 0o755 });
      await chmod(paths.memory, 0o755);
      await writeFile(join(paths.memory, "profile.md"), "# Sam\n", { mode: 0o644 });
      await chmod(join(paths.memory, "profile.md"), 0o644);

      await ensureAgentWorkspace(paths);

      expect(await mode(join(paths.memory, "profile.md"))).toBe(0o600);
      expect(await mode(paths.memory)).toBe(0o700);
      expect(await readFile(join(paths.memory, "profile.md"), "utf8")).toBe("# Sam\n");
    },
  );

  it("keeps instructions the user has edited", async () => {
    const paths = varysPaths({ VARYS_HOME: home });
    await ensureAgentWorkspace(paths);
    await writeFile(join(paths.agent, "AGENTS.md"), "My own rules.\n");

    await ensureAgentWorkspace(paths);

    expect(await readFile(join(paths.agent, "AGENTS.md"), "utf8")).toBe("My own rules.\n");
  });

  it("moves what an older Varys kept hidden into the general folder, overwriting nothing", async () => {
    const paths = varysPaths({ VARYS_HOME: home });
    await mkdir(join(home, "agent", "memory"), { recursive: true });
    await mkdir(join(home, "agent", "frames"), { recursive: true });
    await mkdir(join(home, "routines"), { recursive: true });
    await writeFile(join(home, "agent", "AGENTS.md"), "My own rules.\n");
    await writeFile(join(home, "agent", "memory", "profile.md"), "# Sam\n");
    await writeFile(join(home, "routines", "walk-in.md"), "walk in\n");
    await writeFile(join(home, "routines", "play.md"), "old play\n");
    await mkdir(paths.routines, { recursive: true });
    await writeFile(join(paths.routines, "play.md"), "new play\n");

    const moved = await moveToGeneralFolder(paths);

    expect(moved.sort()).toEqual(["AGENTS.md", "memory", "routines/walk-in.md"]);
    expect(await readFile(join(paths.agent, "AGENTS.md"), "utf8")).toBe("My own rules.\n");
    expect(await readFile(join(paths.memory, "profile.md"), "utf8")).toBe("# Sam\n");
    expect(await readFile(join(paths.routines, "walk-in.md"), "utf8")).toBe("walk in\n");
    expect(await readFile(join(paths.routines, "play.md"), "utf8")).toBe("new play\n");
    // What couldn't move stays where it was, for the user to look at.
    expect(await readdir(join(home, "routines"))).toEqual(["play.md"]);
    expect(await moveToGeneralFolder(paths)).toEqual([]);
  });
});
