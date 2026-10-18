import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { ensureAgentWorkspace } from "../../src/routines/workspace.js";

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

  it("keeps instructions the user has edited", async () => {
    const paths = varysPaths({ VARYS_HOME: home });
    await ensureAgentWorkspace(paths);
    await writeFile(join(paths.agent, "AGENTS.md"), "My own rules.\n");

    await ensureAgentWorkspace(paths);

    expect(await readFile(join(paths.agent, "AGENTS.md"), "utf8")).toBe("My own rules.\n");
  });
});
