import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { ensureAgentWorkspace } from "../../src/memory/workspace.js";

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

  it("keeps instructions the user has edited", async () => {
    const paths = varysPaths({ VARYS_HOME: home });
    await ensureAgentWorkspace(paths);
    await writeFile(join(paths.agent, "AGENTS.md"), "My own rules.\n");

    await ensureAgentWorkspace(paths);

    expect(await readFile(join(paths.agent, "AGENTS.md"), "utf8")).toBe("My own rules.\n");
  });
});
