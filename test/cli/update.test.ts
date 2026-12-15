import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { type UpdateOptions, updateVarys } from "../../src/cli/update.js";
import { type ControlClient, NotRunningError } from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";
import type { Installation } from "../../src/setup/installation.js";

let dir: string;
let root: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "varys-update-"));
  root = join(dir, "app", "lib", "node_modules", "@janykoulen", "varys");
  await mkdir(root, { recursive: true });
  await setVersion("1.0.0");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setVersion(version: string) {
  return writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@janykoulen/varys", version }),
  );
}

function notRunning(): Pick<ControlClient, "stop" | "sensors"> {
  const gone = async () => {
    throw new NotRunningError();
  };
  return { stop: gone, sensors: gone };
}

async function update(options: UpdateOptions, overrides: Partial<CommandContext> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: string[][] = [];
  const context: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: join(dir, ".varys") }),
    client: notRunning() as ControlClient,
    env: { PATH: "/usr/bin" },
    readStdin: async () => "",
    ...overrides,
  };
  const code = await updateVarys(context, {
    run: async (command, args) => {
      ran.push([command, ...args]);
      await setVersion("1.1.0");
      return 0;
    },
    ...options,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), ran };
}

const installer = (): Installation => ({
  kind: "installer",
  root,
  folders: { app: join(dir, "app"), package: root, node: "", launcher: "", launchers: [] },
});

describe("varys update", () => {
  it("runs install.sh again for the copy it installed, with the newest version", async () => {
    const result = await update({
      installation: installer(),
      newest: async () => ({ version: "1.1.0" }),
      platform: "darwin",
    });
    expect(result.ran).toEqual([
      [
        "sh",
        join(root, "install.sh"),
        "--no-setup",
        "--no-modify-path",
        "--from",
        "@janykoulen/varys@1.1.0",
      ],
    ]);
    expect(result.out).toContain("Updated Varys from 1.0.0 to 1.1.0.");
    expect(result.code).toBe(0);
  });

  it("runs install.ps1 again on Windows, past PowerShell's script policy", async () => {
    const result = await update({
      installation: installer(),
      newest: async () => ({ version: "1.1.0" }),
      platform: "win32",
    });
    expect(result.ran).toEqual([
      [
        "powershell",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(root, "install.ps1"),
        "-NoSetup",
        "-NoModifyPath",
        "-From",
        "@janykoulen/varys@1.1.0",
      ],
    ]);
  });

  it("updates an npm copy under its own prefix", async () => {
    const result = await update({
      installation: { kind: "npm", root, prefix: "/usr/local" },
      from: "/tmp/janykoulen-varys-1.1.0.tgz",
    });
    expect(result.ran).toEqual([
      [
        "npm",
        "install",
        "--global",
        "--prefix",
        "/usr/local",
        "--no-fund",
        "/tmp/janykoulen-varys-1.1.0.tgz",
      ],
    ]);
  });

  it("changes nothing when it already is the newest", async () => {
    const result = await update({
      installation: installer(),
      newest: async () => ({ version: "1.0.0" }),
    });
    expect(result).toMatchObject({ code: 0, out: "Varys 1.0.0 is the newest.", ran: [] });
  });

  it("says plainly when npm has no Varys of this project's", async () => {
    const result = await update({
      installation: installer(),
      newest: async () => ({ problem: "not published" }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("npm has no Varys from github.com/JanyKoulen/Varys");
    expect(result.ran).toEqual([]);
  });

  it("stops a running Varys first, and says to start it again", async () => {
    let stopped = false;
    const client = {
      stop: async () => {
        stopped = true;
      },
      sensors: async () => {
        if (stopped) throw new NotRunningError();
        return [];
      },
    };
    const result = await update(
      { installation: installer(), newest: async () => ({ version: "1.1.0" }) },
      { client: client as unknown as ControlClient },
    );
    expect(result.out).toContain("Stopped Varys for the update.");
    expect(result.out).toContain("Start it again with `varys start`.");
  });

  it("says why when the update fails", async () => {
    const result = await update({
      installation: installer(),
      newest: async () => ({ version: "1.1.0" }),
      run: async () => 1,
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("The update didn't finish");
  });

  it("leaves a git checkout to its owner, with the commands to run", async () => {
    const result = await update(
      { installation: { kind: "checkout", root } },
      {
        version: async () => ({
          commit: "abc1234",
          date: "2026-11-18 10:00",
          behind: 3,
          fetched: true,
          detached: false,
          root: "/home/ann/Varys",
        }),
      },
    );
    expect(result.ran).toEqual([]);
    expect(result.out).toContain(
      "cd /home/ann/Varys && git pull --ff-only && npm ci && npm run build",
    );
  });

  it("hands Homebrew's copy to Homebrew", async () => {
    const result = await update({ installation: { kind: "homebrew", root } });
    expect(result.ran).toEqual([["brew", "upgrade", "varys"]]);
  });
});
