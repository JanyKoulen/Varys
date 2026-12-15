import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Capture,
  findInstallation,
  installerFolders,
  missingVarysCommand,
  newestPublished,
  versionAt,
} from "../../src/setup/installation.js";

describe("how this copy of Varys was installed", () => {
  let dir: string;
  const env = { HOME: "/home/ann" };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-installation-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function copyAt(...path: string[]): Promise<string> {
    const root = join(dir, ...path);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "@janykoulen/varys", version: "1.2.3" }),
    );
    return root;
  }

  it("knows a git checkout, which is the user's own folder", async () => {
    const root = await copyAt("Varys");
    await mkdir(join(root, ".git"));
    expect(await findInstallation(join(dir, ".varys"), { root, env })).toEqual({
      kind: "checkout",
      root,
    });
  });

  it("knows the copy install.sh made in ~/.varys/app", async () => {
    const home = join(dir, ".varys");
    // Where this computer's installer puts it: install.sh's folders, or install.ps1's on Windows.
    const folders = installerFolders(home, env);
    const root = await copyAt(relative(dir, folders.package));
    expect(await findInstallation(home, { root, env })).toEqual({
      kind: "installer",
      root,
      folders,
    });
  });

  it("knows a checkout install.sh linked in with --from, as the checkout", async () => {
    const home = join(dir, ".varys");
    const checkout = await copyAt("Varys");
    await mkdir(join(checkout, ".git"));
    const linked = installerFolders(home, env).package;
    await mkdir(dirname(linked), { recursive: true });
    await symlink(checkout, linked);
    expect((await findInstallation(home, { root: checkout, env })).kind).toBe("checkout");
  });

  it("says why the terminal has no varys command: a clone run with npx, or a PATH to reload", async () => {
    const bin = join(dir, "bin");
    await mkdir(bin);
    const clone = { kind: "checkout", root: join(dir, "Varys") } as const;
    expect(await missingVarysCommand(clone, { PATH: bin }, "linux")).toBe("clone");
    // npx's own folder, which has a varys for that run alone, isn't the terminal's.
    const npx = join(dir, ".npm", "_npx", "a45d", "node_modules", ".bin");
    await mkdir(npx, { recursive: true });
    await writeFile(join(npx, "varys"), "#!/bin/sh\n");
    await chmod(join(npx, "varys"), 0o755);
    expect(await missingVarysCommand(clone, { PATH: `${npx}${delimiter}${bin}` }, "linux")).toBe(
      "clone",
    );
    const home = join(dir, ".varys");
    const folders = installerFolders(home, { HOME: dir });
    const installed = { kind: "installer", root: folders.package, folders } as const;
    // Nothing to reload until install.sh made the command.
    expect(await missingVarysCommand(installed, { PATH: bin }, "linux")).toBeUndefined();
    await mkdir(join(dir, ".local", "bin"), { recursive: true });
    await writeFile(folders.launcher, "#!/bin/sh\n");
    expect(await missingVarysCommand(installed, { PATH: bin }, "linux")).toBe("new terminal");
    // Once a terminal finds a varys command, there is nothing to say.
    await writeFile(join(bin, "varys"), "#!/bin/sh\n");
    await chmod(join(bin, "varys"), 0o755);
    expect(await missingVarysCommand(clone, { PATH: bin }, "linux")).toBeUndefined();
  });

  it("knows npm's global packages, Homebrew's and npx's", async () => {
    const home = join(dir, ".varys");
    // A scoped package sits a folder deeper than an unscoped one; both are under the prefix.
    for (const name of [["@janykoulen", "varys"], ["varys"]]) {
      const npm = await copyAt("usr", "lib", "node_modules", ...name);
      expect(await findInstallation(home, { root: npm, env })).toEqual({
        kind: "npm",
        root: npm,
        prefix: join(dir, "usr"),
      });
    }
    const brew = await copyAt(
      "Cellar",
      "varys",
      "1.2.3",
      "libexec",
      "lib",
      "node_modules",
      "@janykoulen",
      "varys",
    );
    expect((await findInstallation(home, { root: brew, env })).kind).toBe("homebrew");
    const npx = await copyAt(".npm", "_npx", "abc", "node_modules", "@janykoulen", "varys");
    expect((await findInstallation(home, { root: npx, env })).kind).toBe("npx");
    const inside = await copyAt("project", "node_modules", "@janykoulen", "varys");
    for (const platform of ["linux", "win32"] as const) {
      expect((await findInstallation(home, { root: inside, env, platform })).kind).toBe(
        "elsewhere",
      );
    }
  });

  it("knows npm's global packages on Windows by the command beside them", async () => {
    const home = join(dir, ".varys");
    const npm = await copyAt("AppData", "Roaming", "npm", "node_modules", "@janykoulen", "varys");
    const prefix = join(dir, "AppData", "Roaming", "npm");
    await writeFile(join(prefix, "varys.cmd"), "");
    expect(await findInstallation(home, { root: npm, env, platform: "win32" })).toEqual({
      kind: "npm",
      root: npm,
      prefix,
    });
    expect((await findInstallation(home, { root: npm, env, platform: "linux" })).kind).toBe(
      "elsewhere",
    );
  });

  it("reads the version a copy has now", async () => {
    expect(await versionAt(await copyAt("Varys"))).toBe("1.2.3");
    expect(await versionAt(join(dir, "nothing"))).toBeUndefined();
  });

  it("puts the command where install.sh does, or where VARYS_BIN_DIR says", () => {
    expect(installerFolders("/h/.varys", { HOME: "/h" }, "linux").launcher).toBe(
      join("/h", ".local", "bin", "varys"),
    );
    expect(installerFolders("/h/.varys", { VARYS_BIN_DIR: "/opt/bin" }, "linux").launcher).toBe(
      join("/opt/bin", "varys"),
    );
  });

  it("knows where install.ps1 puts Varys and its command on Windows", () => {
    const folders = installerFolders(join("h", ".varys"), { HOME: "h" }, "win32");
    expect(folders.package).toBe(
      join("h", ".varys", "app", "node_modules", "@janykoulen", "varys"),
    );
    expect(folders.launcher).toBe(join("h", ".local", "bin", "varys.cmd"));
    // Git Bash runs the script beside it.
    expect(folders.launchers).toEqual([folders.launcher, join("h", ".local", "bin", "varys")]);
  });
});

describe("the newest Varys on npm", () => {
  const answering =
    (code: number, stdout: string): Capture =>
    async () => ({ code, stdout });

  it("is the version npm has, when the package is this project's", async () => {
    const asked: string[][] = [];
    const npm: Capture = async (command, args) => {
      asked.push([command, ...args]);
      const from = "git+https://github.com/JanyKoulen/Varys.git";
      return { code: 0, stdout: JSON.stringify({ version: "1.4.0", "repository.url": from }) };
    };
    expect(await newestPublished({}, npm)).toEqual({ version: "1.4.0" });
    expect(asked).toEqual([
      ["npm", "view", "@janykoulen/varys", "version", "repository.url", "--json"],
    ]);
  });

  it("doesn't count a package of that name from someone else", async () => {
    const npm = answering(
      0,
      JSON.stringify({ version: "6.6.6", "repository.url": "git+https://github.com/x/varys.git" }),
    );
    expect(await newestPublished({}, npm)).toEqual({ problem: "not published" });
  });

  it("says when there is none, and when npm can't be asked", async () => {
    const missing = answering(1, JSON.stringify({ error: { code: "E404" } }));
    expect(await newestPublished({}, missing)).toEqual({ problem: "not published" });
    expect(await newestPublished({}, answering(1, ""))).toEqual({ problem: "unreachable" });
  });
});
