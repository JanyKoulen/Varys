import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installerFolders } from "../../src/setup/installation.js";
import {
  disconnectAllAgents,
  removeInstallerFiles,
  withoutInstallerLines,
} from "../../src/setup/uninstall.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-uninstall-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("the lines install.sh added", () => {
  it("go, with the blank line before each, and everything else stays", () => {
    const text = [
      "alias ll='ls -l'",
      "",
      'export PATH="$HOME/.local/bin:$PATH" # Added by the Varys installer',
      "export EDITOR=vim",
      "",
    ].join("\n");
    expect(withoutInstallerLines(text)).toBe("alias ll='ls -l'\nexport EDITOR=vim\n");
  });
});

describe("removing what the installer made", () => {
  it("removes Varys, its Node, its command and its PATH lines, and keeps the settings", async () => {
    const varysHome = join(home, ".varys");
    const env = { HOME: home };
    const folders = installerFolders(varysHome, env);
    await mkdir(folders.package, { recursive: true });
    await mkdir(join(folders.node, "bin"), { recursive: true });
    await mkdir(join(varysHome, "models"), { recursive: true });
    await writeFile(join(varysHome, "config.json"), "{}");
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(folders.launcher, "#!/bin/sh\n# Made by the Varys installer: runs Varys\n");
    await writeFile(
      join(home, ".zshrc"),
      'x=1\n\nexport PATH="$HOME/.local/bin:$PATH" # Added by the Varys installer\n',
    );
    await chmod(join(home, ".zshrc"), 0o644);
    const zshMode = 0o644;
    const said: string[] = [];
    const problems = await removeInstallerFiles({
      folders,
      varysHome,
      userHome: home,
      env,
      say: (line) => said.push(line),
    });
    expect(problems).toBe(0);
    expect(existsSync(folders.app)).toBe(false);
    expect(existsSync(folders.node)).toBe(false);
    expect(existsSync(folders.launcher)).toBe(false);
    expect(await readFile(join(home, ".zshrc"), "utf8")).toBe("x=1\n");
    // Written whole, beside it then renamed, with the mode it had.
    if (process.platform !== "win32")
      expect((await stat(join(home, ".zshrc"))).mode & 0o777).toBe(zshMode);
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(varysHome, "config.json"))).toBe(true);
    expect(existsSync(join(varysHome, "models"))).toBe(true);
    expect(said.join("\n")).toContain("Removed Varys itself");
  });

  it("removes both files of the varys command install.ps1 made on Windows", async () => {
    const varysHome = join(home, ".varys");
    const folders = installerFolders(varysHome, { HOME: home }, "win32");
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    for (const launcher of folders.launchers) {
      await writeFile(launcher, "rem Made by the Varys installer: runs Varys\r\n");
    }
    await removeInstallerFiles({ folders, varysHome, userHome: home, env: {}, say: () => {} });
    expect(folders.launchers.filter((launcher) => existsSync(launcher))).toEqual([]);
  });

  it("leaves a varys command it didn't make", async () => {
    const folders = installerFolders(join(home, ".varys"), { HOME: home });
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(folders.launcher, "#!/bin/sh\necho mine\n");
    await removeInstallerFiles({
      folders,
      varysHome: join(home, ".varys"),
      userHome: home,
      env: {},
      say: () => {},
    });
    expect(await readFile(folders.launcher, "utf8")).toContain("mine");
  });
});

describe("taking Varys out of the agents", () => {
  it("removes the Claude Code plugin, the MCP servers and the copied skills", async () => {
    const skill = join(home, ".agents", "skills", "varys");
    await mkdir(join(skill, "references"), { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: varys\n---\n");
    const own = join(home, ".claude", "skills", "varys");
    await mkdir(own, { recursive: true });
    await writeFile(join(own, "SKILL.md"), "my own notes\n");
    const ran: string[] = [];
    const said: string[] = [];
    const problems = await disconnectAllAgents({
      env: {},
      userHome: home,
      exec: async (command, args) => {
        ran.push([command, ...args].join(" "));
        return 0;
      },
      say: (line) => said.push(line),
    });
    expect(problems).toBe(0);
    expect(ran).toEqual([
      "claude plugin uninstall varys@varys --scope user",
      "claude plugin marketplace remove varys",
      "claude mcp remove --scope user varys",
      "codex mcp remove varys",
    ]);
    expect(existsSync(skill)).toBe(false);
    expect(existsSync(own)).toBe(true);
    expect(said).toContain("Took the Varys plugin out of Claude Code.");
    expect(said.join("\n")).not.toContain("none to remove");
  });
});
