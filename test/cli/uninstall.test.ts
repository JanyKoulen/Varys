import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { type UninstallOptions, uninstallVarys } from "../../src/cli/uninstall.js";
import { type ControlClient, NotRunningError } from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";
import { loadOrCreateCertificate } from "../../src/server/certificate.js";
import { installerFolders } from "../../src/setup/installation.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "varys-uninstall-cli-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function notRunning(): ControlClient {
  const gone = async () => {
    throw new NotRunningError();
  };
  return { stop: gone, sensors: gone } as unknown as ControlClient;
}

async function uninstall(
  options: Partial<UninstallOptions>,
  overrides: Partial<CommandContext> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: string[] = [];
  const context: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: join(home, ".varys") }),
    client: notRunning(),
    env: { HOME: home },
    readStdin: async () => "",
    interactive: true,
    ...overrides,
  };
  const code = await uninstallVarys(context, {
    all: false,
    yes: false,
    userHome: home,
    installation: { kind: "checkout", root: join(home, "Varys") },
    exec: async () => 1,
    run: async (command, args) => {
      ran.push([command, ...args].join(" "));
      return 0;
    },
    ...options,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), ran };
}

describe("varys uninstall", () => {
  it("asks first, and removes nothing on a no", async () => {
    let asked = "";
    const result = await uninstall({
      confirm: async (question) => {
        asked = question;
        return false;
      },
    });
    expect(asked).toBe("Remove Varys from this computer and from your agents?");
    expect(result).toMatchObject({ code: 1, out: "Nothing was removed." });
  });

  it("needs --yes without a terminal to ask at", async () => {
    const result = await uninstall({}, { interactive: false });
    expect(result.code).toBe(2);
    expect(result.err).toContain("--yes");
  });

  it("removes install.sh's copy and keeps the settings and routines", async () => {
    const varysHome = join(home, ".varys");
    const folders = installerFolders(varysHome, { HOME: home });
    await mkdir(folders.package, { recursive: true });
    await writeFile(join(varysHome, "config.json"), "{}");
    const result = await uninstall({
      yes: true,
      installation: { kind: "installer", root: folders.package, folders },
    });
    expect(result.code).toBe(0);
    expect(existsSync(folders.app)).toBe(false);
    expect(existsSync(join(varysHome, "config.json"))).toBe(true);
    expect(result.out).toContain("Varys is uninstalled.");
    expect(result.out).toContain(`Kept your settings, keys and models in ${varysHome}`);
  });

  it("with --all, deletes ~/.varys too, but never the user's routines", async () => {
    const paths = varysPaths({ VARYS_HOME: join(home, ".varys") });
    await mkdir(paths.home, { recursive: true });
    await writeFile(paths.config, "{}");
    const result = await uninstall({ yes: true, all: true });
    expect(existsSync(paths.home)).toBe(false);
    expect(result.out).toContain(`Kept your routines and profile in ${paths.agent}`);
  });

  it("with --all, keeps the routines, profile and photos kept inside VARYS_HOME", async () => {
    const paths = varysPaths({ VARYS_HOME: join(home, ".varys") });
    await mkdir(join(paths.agent, "routines"), { recursive: true });
    await writeFile(join(paths.agent, "routines", "walk-in.md"), "Hi.\n");
    await mkdir(paths.photos, { recursive: true });
    await writeFile(join(paths.photos, "door.jpg"), "jpeg");
    await mkdir(join(paths.home, "models"), { recursive: true });
    await writeFile(paths.config, "{}");

    const result = await uninstall({ yes: true, all: true });

    expect(existsSync(join(paths.agent, "routines", "walk-in.md"))).toBe(true);
    expect(existsSync(join(paths.photos, "door.jpg"))).toBe(true);
    expect(existsSync(paths.config)).toBe(false);
    expect(existsSync(join(paths.home, "models"))).toBe(false);
    expect(result.out).toContain(`Kept your routines and profile in ${paths.agent}`);
  });

  it("with --all, stops this computer trusting Varys's certificate before deleting it", async () => {
    const paths = varysPaths({ VARYS_HOME: join(home, ".varys") });
    await loadOrCreateCertificate(paths.certs, { hostnames: ["localhost"], addresses: [] });
    const runs: string[] = [];
    const exec = async (command: string, args: string[]) => {
      runs.push(`${command} ${args[0]}`);
      return 0;
    };

    const result = await uninstall({
      yes: true,
      all: true,
      trust: { platform: "darwin", exec, userHome: home },
    });

    expect(runs).toEqual([
      "security verify-cert",
      "security remove-trusted-cert",
      "security delete-certificate",
    ]);
    expect(result.out).toContain("This Mac no longer trusts Varys's certificate.");
    expect(result.out).toContain("A phone that trusts Varys's certificate keeps it");
    expect(existsSync(paths.certs)).toBe(false);
    expect(result.code).toBe(0);
  });

  it("with --all, leaves the trust store alone when it doesn't trust the certificate", async () => {
    const paths = varysPaths({ VARYS_HOME: join(home, ".varys") });
    await loadOrCreateCertificate(paths.certs, { hostnames: ["localhost"], addresses: [] });
    const runs: string[] = [];
    const exec = async (command: string, args: string[]) => {
      runs.push(`${command} ${args[0]}`);
      return 1;
    };

    const result = await uninstall({
      yes: true,
      all: true,
      trust: { platform: "darwin", exec, userHome: home },
    });

    expect(runs).toEqual(["security verify-cert"]);
    expect(result.out).not.toContain("no longer trusts");
    expect(result.code).toBe(0);
  });

  it("removes an npm copy with npm, under its prefix", async () => {
    const result = await uninstall({
      yes: true,
      installation: {
        kind: "npm",
        root: "/usr/local/lib/node_modules/@janykoulen/varys",
        prefix: "/usr/local",
      },
    });
    expect(result.ran).toEqual(["npm uninstall --global --prefix /usr/local @janykoulen/varys"]);
  });

  it("leaves a git checkout's folder to its owner", async () => {
    const result = await uninstall({ yes: true });
    expect(result.out).toContain("git checkout, your own folder");
    expect(result.ran).toEqual([]);
  });
});
