import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// install.ps1, run for real by PowerShell against a small stand-in for Varys packed with
// `npm pack`, in a home folder of its own, with nothing from the network. Windows runs it with its
// own PowerShell; elsewhere it runs wherever PowerShell 7 (pwsh) is installed, which covers all but
// what only Windows has: the PATH kept in the registry and varys.cmd. It never changes the PATH of
// the computer it runs on: every run is told -NoModifyPath.

const script = resolve("install.ps1");
const onWindows = process.platform === "win32";
// Where it is, as the runs' own PATH leaves it out: Windows PowerShell, or pwsh on the PATH here.
const powershell = onWindows
  ? join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    )
  : spawnSync("sh", ["-c", "command -v pwsh"], { encoding: "utf8" }).stdout.trim();
const realNode = process.execPath;
const realNpmCli = onWindows
  ? join(dirname(realNode), "node_modules", "npm", "bin", "npm-cli.js")
  : join(dirname(realNode), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
const zipTool = onWindows ? "tar" : "zip";
const found = (command: string, args: string[]) =>
  spawnSync(command, args, { stdio: "ignore" }).status === 0;
const runnable =
  powershell !== "" &&
  found(powershell, ["-NoProfile", "-Command", "exit 0"]) &&
  existsSync(realNpmCli);

/** The stand-in's command: it prints the Node it ran on and its arguments. */
const ranCommand = 'console.log(["ran", process.execPath, ...process.argv.slice(2)].join(" "));\n';

let dir: string;
let tarball: string;

function npm(args: string[], cwd: string) {
  execFileSync(realNode, [realNpmCli, ...args], { cwd, stdio: "ignore" });
}

async function makeStandIn(): Promise<string> {
  const source = join(dir, "stand-in");
  await mkdir(join(source, "dist", "cli"), { recursive: true });
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({ name: "@janykoulen/varys", version: "9.8.7", type: "module" }),
  );
  await writeFile(join(source, "dist", "cli", "main.js"), ranCommand);
  npm(["pack", "--pack-destination", dir], source);
  return join(dir, "janykoulen-varys-9.8.7.tgz");
}

/**
 * A copy of the repository as a zip download unpacks: its source, a lockfile and this
 * install.ps1, and a build that makes the command, as `npm run build` does.
 */
async function makeCopy(): Promise<string> {
  const copy = await mkdtemp(join(dir, "copy-"));
  await mkdir(join(copy, "src", "cli"), { recursive: true });
  const manifest = {
    name: "@janykoulen/varys",
    version: "9.8.8",
    type: "module",
    files: ["dist"],
    scripts: { prepare: "node build.mjs" },
  };
  await writeFile(join(copy, "package.json"), JSON.stringify(manifest, null, 2));
  await writeFile(
    join(copy, "package-lock.json"),
    JSON.stringify({
      name: "@janykoulen/varys",
      version: "9.8.8",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "@janykoulen/varys", version: "9.8.8" } },
    }),
  );
  await writeFile(join(copy, "src", "cli", "main.ts"), "");
  await writeFile(
    join(copy, "build.mjs"),
    `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist/cli", { recursive: true });
writeFileSync("dist/cli/main.js", ${JSON.stringify(ranCommand)});
`,
  );
  await copyFile(script, join(copy, "install.ps1"));
  return copy;
}

/**
 * A folder laid out like Node for Windows: node.exe, and npm's command line in node_modules,
 * here with the code given. node.exe is this computer's own Node: a copy on Windows, a script that
 * runs it elsewhere.
 */
async function makeNode(folder: string, npmCli: string): Promise<void> {
  await mkdir(join(folder, "node_modules", "npm", "bin"), { recursive: true });
  const node = join(folder, "node.exe");
  if (onWindows) {
    await copyFile(realNode, node);
  } else {
    await writeFile(node, `#!/bin/sh\nexec "${realNode}" "$@"\n`);
    await chmod(node, 0o755);
  }
  await writeFile(join(folder, "node_modules", "npm", "bin", "npm-cli.js"), npmCli);
}

/** npm's own command line, for a Node made by {@link makeNode}. */
const realNpm = `require(${JSON.stringify(realNpmCli)});\n`;

/** A Node download for Windows, as nodejs.org lays it out. */
async function makeMirror(corrupt = false): Promise<string> {
  const mirror = await mkdtemp(join(dir, "mirror-"));
  const name = "node-v24.0.0-win-x64";
  await makeNode(join(mirror, "build", name), realNpm);
  const folder = join(mirror, "latest-v24.x");
  await mkdir(folder, { recursive: true });
  const file = join(folder, `${name}.zip`);
  if (onWindows) {
    execFileSync("tar", ["-a", "-c", "-f", file, "-C", join(mirror, "build"), name]);
  } else {
    execFileSync("zip", ["-qr", file, name], { cwd: join(mirror, "build") });
  }
  const sum = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  await writeFile(
    join(folder, "SHASUMS256.txt"),
    `${"1".repeat(64)}  node-v24.0.0-linux-x64.tar.gz\n${corrupt ? "0".repeat(64) : sum}  ${name}.zip\n`,
  );
  return pathToFileURL(mirror).href;
}

interface Run {
  code: number | null;
  out: string;
  home: string;
}

/** The environment of a run: a home folder of its own, and a PATH with only `folders` on it. */
function environment(home: string, folders: string[], extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(path|home|userprofile|varys_.*|npm_.*)$/i.test(key)) env[key] = value;
  }
  // Windows' own programs, or sh alone, which npm runs packages' scripts with.
  const system = onWindows
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")]
    : [join(dir, "system-bin")];
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    PATH: [...folders, ...system].join(onWindows ? ";" : ":"),
    POWERSHELL_TELEMETRY_OPTOUT: "1",
    npm_config_cache: join(dir, "npm-cache"),
    ...extra,
  };
}

async function install(
  args: string[],
  options: { node?: boolean; env?: Record<string, string>; script?: string; home?: string } = {},
): Promise<Run> {
  const home = options.home ?? (await mkdtemp(join(dir, "home-")));
  const folders = options.node === false ? [] : [dirname(realNode)];
  const result = spawnSync(
    powershell,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", options.script ?? script, ...args],
    { cwd: dir, encoding: "utf8", env: environment(home, folders, options.env) },
  );
  return { code: result.status, out: `${result.stdout}${result.stderr}`, home };
}

/** Runs the varys command the installer made, as a terminal would. */
function varys(home: string, ...args: string[]): string {
  const bin = join(home, ".local", "bin");
  const env = environment(home, [dirname(realNode)]);
  return onWindows
    ? execFileSync("cmd.exe", ["/d", "/c", join(bin, "varys.cmd"), ...args], {
        encoding: "utf8",
        env,
      })
    : execFileSync("/bin/sh", [join(bin, "varys"), ...args], { encoding: "utf8", env });
}

const firstLine = (text: string) => text.split(/\r?\n/)[0];

describe.runIf(runnable)("install.ps1", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-install-ps1-"));
    if (!onWindows) {
      await mkdir(join(dir, "system-bin"));
      await symlink("/bin/sh", join(dir, "system-bin", "sh"));
    }
    tarball = await makeStandIn();
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("installs a packed Varys with the Node already here, and a varys command that runs it", async () => {
    const run = await install([
      "-From",
      "./janykoulen-varys-9.8.7.tgz",
      "-NoModifyPath",
      "-NoSetup",
    ]);
    expect(run.out).toContain("Varys 9.8.7 in ~");
    expect(run.code).toBe(0);
    expect(firstLine(varys(run.home, "status"))).toBe(`ran ${realNode} status`);
    // Git Bash, where agents run their commands, has its own varys beside varys.cmd.
    expect(existsSync(join(run.home, ".local", "bin", "varys"))).toBe(true);
    expect(await readFile(join(run.home, ".varys", "node-path"), "utf8")).toBe(`${realNode}\n`);
    expect(run.out).toContain("run this in a terminal: varys setup");
  }, 60_000);

  it("replaces the copy an older installer put there under the name varys", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    const app = join(home, ".varys", "app");
    const old = await mkdtemp(join(dir, "old-"));
    await writeFile(join(old, "package.json"), JSON.stringify({ name: "varys", version: "9.8.6" }));
    npm(["pack", "--pack-destination", old], old);
    npm(["install", "--global", "--prefix", app, join(old, "varys-9.8.6.tgz")], old);
    const run = await install(["-From", tarball, "-NoModifyPath", "-NoSetup"], { home });
    expect(run.code).toBe(0);
    const modules = onWindows ? join(app, "node_modules") : join(app, "lib", "node_modules");
    expect(existsSync(join(modules, "varys"))).toBe(false);
    expect(firstLine(varys(home, "status"))).toBe(`ran ${realNode} status`);
  }, 60_000);

  it("keeps the settings of a Varys set up before, and doesn't start setup again", async () => {
    const first = await install(["-From", tarball, "-NoModifyPath"]);
    await writeFile(join(first.home, ".varys", "config.json"), "{}\n");
    const again = await install(["-From", tarball, "-NoModifyPath"], { home: first.home });
    expect(again.code).toBe(0);
    expect(again.out).toContain("your settings are as they were");
    expect(again.out).not.toContain("varys setup");
    expect(await readFile(join(first.home, ".varys", "config.json"), "utf8")).toBe("{}\n");
  }, 60_000);

  it.runIf(found(zipTool, ["--help"]) || onWindows)(
    "downloads Node for Varys alone when there is none, checked against its checksum",
    async () => {
      const run = await install(["-From", tarball, "-NoModifyPath", "-NoSetup"], {
        node: false,
        env: { VARYS_NODE_MIRROR: await makeMirror() },
      });
      expect(run.out).toContain("Node 24 for Varys");
      expect(run.code).toBe(0);
      const node = join(run.home, ".varys", "node", "node.exe");
      expect(await readFile(join(run.home, ".varys", "node-path"), "utf8")).toBe(`${node}\n`);
      // The downloaded node.exe is a copy of this Node on Windows, elsewhere a script that runs it.
      expect(firstLine(varys(run.home, "now"))).toBe(`ran ${onWindows ? node : realNode} now`);
    },
    120_000,
  );

  it("refuses a Node download whose checksum doesn't match", async () => {
    const run = await install(["-From", tarball, "-NoModifyPath", "-NoSetup"], {
      node: false,
      env: { VARYS_NODE_MIRROR: await makeMirror(true) },
    });
    expect(run.code).toBe(1);
    expect(run.out).toContain("doesn't match its published checksum");
    expect(existsSync(join(run.home, ".varys", "node"))).toBe(false);
  }, 60_000);

  it("downloads Node only over https", async () => {
    const run = await install(["-From", tarball, "-NoModifyPath", "-NoSetup"], {
      node: false,
      env: { VARYS_NODE_MIRROR: "http://127.0.0.1:9" },
    });
    expect(run.code).toBe(1);
    expect(run.out).toContain("isn't an https address");
    expect(existsSync(join(run.home, ".varys", "node"))).toBe(false);
  }, 60_000);

  it("installs nothing from npm while the package called @janykoulen/varys isn't this project's, and leaves PowerShell open", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    // A Node for Varys whose npm says the package called @janykoulen/varys is someone else's.
    await makeNode(
      join(home, ".varys", "node"),
      'console.log("git+https://github.com/someone-else/varys.git");\n',
    );
    // Read into PowerShell, as `irm | iex` does, rather than run in a copy of the repository.
    const result = spawnSync(
      powershell,
      [
        "-NoProfile",
        "-Command",
        `Get-Content -Raw -LiteralPath '${script}' | Invoke-Expression; 'PowerShell is still open'`,
      ],
      { cwd: dir, encoding: "utf8", env: environment(home, [], { VARYS_NO_MODIFY_PATH: "1" }) },
    );
    expect(result.stdout).toContain(
      "npm's package called @janykoulen/varys isn't Varys from github.com/JanyKoulen/Varys",
    );
    expect(result.stdout).toContain("PowerShell is still open");
    expect(existsSync(join(home, ".varys", "app"))).toBe(false);
  }, 60_000);

  it("says so when npm can't find Varys, such as with no internet connection", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    // A Node for Varys whose npm finds nothing.
    await makeNode(join(home, ".varys", "node"), "");
    const result = spawnSync(
      powershell,
      [
        "-NoProfile",
        "-Command",
        `Get-Content -Raw -LiteralPath '${script}' | Invoke-Expression; 'PowerShell is still open'`,
      ],
      { cwd: dir, encoding: "utf8", env: environment(home, [], { VARYS_NO_MODIFY_PATH: "1" }) },
    );
    expect(result.stdout).toContain("couldn't find Varys on npm. Check the internet connection");
    expect(existsSync(join(home, ".varys", "app"))).toBe(false);
  }, 60_000);

  it("builds and installs the copy of the repository it is run from", async () => {
    const copy = await makeCopy();
    const run = await install(["-NoModifyPath", "-NoSetup"], {
      script: join(copy, "install.ps1"),
    });
    expect(run.out).toContain("Building Varys in");
    expect(run.out).toContain("Varys 9.8.8 in ~");
    expect(run.code).toBe(0);
    expect(firstLine(varys(run.home, "status"))).toBe(`ran ${realNode} status`);
  }, 60_000);

  it("leaves a varys command it didn't make where it is", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    const mine = join(home, ".local", "bin", onWindows ? "varys.cmd" : "varys");
    await mkdir(dirname(mine), { recursive: true });
    await writeFile(mine, "echo mine\n");
    const run = await install(["-From", tarball, "-NoModifyPath", "-NoSetup"], { home });
    expect(run.code).toBe(1);
    expect(run.out).toContain("isn't the installer's");
    expect(await readFile(mine, "utf8")).toBe("echo mine\n");
  }, 60_000);

  it("says which options there are", async () => {
    const run = await install(["-Help"]);
    expect(run.code).toBe(0);
    expect(run.out).toContain("-From <package>");
  });
});
