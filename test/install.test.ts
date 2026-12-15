import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// install.sh, run for real against a small stand-in for Varys packed with `npm pack`, in a home
// folder of its own, with nothing from the network: Node comes from the PATH or a mirror folder.

const script = resolve("install.sh");
const realNode = process.execPath;
const realNpm = join(dirname(realNode), "npm");
// What the script needs from the system, without the Node on this computer's PATH. Each is the
// system's own copy, found in these folders rather than on the PATH, where a wrapper of the same
// name (a sandbox's guard around rm, a version manager's shim) can stand in front of it.
const systemFolders = "/usr/bin:/bin:/usr/sbin:/sbin";
const tools = [
  "sh",
  "uname",
  "mktemp",
  "curl",
  "tar",
  "gzip",
  "grep",
  "head",
  "cut",
  "sha256sum",
  "shasum",
  "dirname",
  "basename",
  "mkdir",
  "mv",
  "rm",
  "chmod",
  "cat",
  "sed",
  "sysctl",
  "env",
  "perl",
];

/** The stand-in's command: it prints the Node it ran on and its arguments. */
const ranCommand = 'console.log(["ran", process.execPath, ...process.argv.slice(2)].join(" "));\n';

let dir: string;
let systemBin: string;
let tarball: string;

async function makeStandIn(): Promise<string> {
  const source = join(dir, "stand-in");
  await mkdir(join(source, "dist", "cli"), { recursive: true });
  await mkdir(join(source, "plugin", "bin"), { recursive: true });
  await writeFile(
    join(source, "package.json"),
    JSON.stringify({ name: "@janykoulen/varys", version: "9.8.7", type: "module" }),
  );
  await writeFile(join(source, "dist", "cli", "main.js"), ranCommand);
  await copyFile("plugin/bin/varys", join(source, "plugin", "bin", "varys"));
  execFileSync(realNpm, ["pack", "--pack-destination", dir], {
    cwd: source,
    stdio: "ignore",
    env: { ...process.env, PATH: `${dirname(realNode)}:${process.env.PATH ?? ""}` },
  });
  return join(dir, "janykoulen-varys-9.8.7.tgz");
}

/**
 * A stand-in for a clone of Varys's repository: its source, a lockfile and this install.sh, and
 * a build that makes the command, as `npm run build` does.
 */
async function makeClone(): Promise<string> {
  const clone = await mkdtemp(join(dir, "clone-"));
  await mkdir(join(clone, "src", "cli"), { recursive: true });
  await mkdir(join(clone, "plugin", "bin"), { recursive: true });
  const manifest = {
    name: "@janykoulen/varys",
    version: "9.8.8",
    type: "module",
    files: ["dist", "plugin"],
    scripts: { prepare: "node build.mjs" },
  };
  await writeFile(join(clone, "package.json"), JSON.stringify(manifest, null, 2));
  await writeFile(
    join(clone, "package-lock.json"),
    JSON.stringify({
      name: "@janykoulen/varys",
      version: "9.8.8",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "@janykoulen/varys", version: "9.8.8" } },
    }),
  );
  await writeFile(join(clone, "src", "cli", "main.ts"), "");
  await writeFile(
    join(clone, "build.mjs"),
    `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist/cli", { recursive: true });
writeFileSync("dist/cli/main.js", ${JSON.stringify(ranCommand)});
`,
  );
  await copyFile("plugin/bin/varys", join(clone, "plugin", "bin", "varys"));
  await copyFile(script, join(clone, "install.sh"));
  return clone;
}

/** A Node download, as nodejs.org lays it out, of this computer's own Node. */
async function makeMirror(corrupt = false): Promise<string> {
  const mirror = join(dir, corrupt ? "bad-mirror" : "mirror");
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const name = `node-v24.0.0-${os}-${arch}`;
  const bin = join(mirror, "build", name, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "node"), `#!/bin/sh\nexec "${realNode}" "$@"\n`);
  await writeFile(join(bin, "npm"), `#!/bin/sh\nexec "${realNpm}" "$@"\n`);
  await chmod(join(bin, "node"), 0o755);
  await chmod(join(bin, "npm"), 0o755);
  const folder = join(mirror, "latest-v24.x");
  await mkdir(folder, { recursive: true });
  const file = join(folder, `${name}.tar.gz`);
  execFileSync("tar", ["-czf", file, "-C", join(mirror, "build"), name]);
  const sum = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  await writeFile(
    join(folder, "SHASUMS256.txt"),
    `${corrupt ? "0".repeat(64) : sum}  ${name}.tar.gz\n${"1".repeat(64)}  ${name}.tar.xz\n`,
  );
  return pathToFileURL(mirror).href;
}

interface Run {
  code: number | null;
  out: string;
  home: string;
}

async function install(
  args: string[],
  options: {
    node?: boolean;
    npmView?: string;
    env?: Record<string, string>;
    /** The install.sh to run: by default this repository's own. */
    script?: string;
  } = {},
): Promise<Run> {
  const home = await mkdtemp(join(dir, "home-"));
  const bin = join(home, "system-bin");
  await mkdir(bin);
  if (options.node !== false) await symlink(realNode, join(bin, "node"));
  if (options.npmView !== undefined) {
    await writeFile(join(bin, "npm"), `#!/bin/sh\necho "${options.npmView}"\n`);
    await chmod(join(bin, "npm"), 0o755);
  } else if (options.node !== false) {
    await symlink(realNpm, join(bin, "npm"));
  }
  const result = spawnSync("sh", [options.script ?? script, "--no-setup", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      HOME: home,
      PATH: `${bin}:${systemBin}`,
      SHELL: "/bin/zsh",
      npm_config_cache: join(dir, "npm-cache"),
      ...options.env,
    },
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}`, home };
}

function varys(home: string, ...args: string[]): string {
  return execFileSync(join(home, ".local", "bin", "varys"), args, {
    encoding: "utf8",
    env: { HOME: home, PATH: systemBin },
  });
}

describe.skipIf(process.platform === "win32")("install.sh", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-install-"));
    systemBin = join(dir, "system-bin");
    await mkdir(systemBin);
    for (const tool of tools) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
        env: { PATH: systemFolders },
      });
      const path = found.stdout.trim();
      if (found.status === 0 && path.startsWith("/")) await symlink(path, join(systemBin, tool));
    }
    tarball = await makeStandIn();
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("installs a packed Varys with the Node already here, and a varys command that runs it", async () => {
    const run = await install(["--from", "./janykoulen-varys-9.8.7.tgz"]);
    expect(run.out).toContain("Varys 9.8.7 in ~/.varys/app");
    expect(run.code).toBe(0);
    expect(varys(run.home, "status")).toBe(`ran ${realNode} status\n`);
    expect(await readFile(join(run.home, ".varys", "node-path"), "utf8")).toContain("node");
    // Without a terminal, it says what to run next instead of starting setup.
    expect(run.out).toContain("run this in a terminal: varys setup");
    // Keys, logs and what Varys heard go in there: only the user may look inside.
    expect((await stat(join(run.home, ".varys"))).mode & 0o777).toBe(0o700);
  }, 60_000);

  it("does nothing when the download is cut off part of the way", async () => {
    const whole = await readFile(script, "utf8");
    const lines = whole.split("\n");
    for (const kept of [0.25, 0.5, 0.75, 0.99].map((part) => Math.floor(lines.length * part))) {
      const home = await mkdtemp(join(dir, "cut-"));
      const cut = join(home, "install.sh");
      await writeFile(cut, lines.slice(0, kept).join("\n"));
      spawnSync("sh", [cut, "--no-setup", "--from", tarball], {
        cwd: dir,
        encoding: "utf8",
        env: { HOME: home, PATH: `${dirname(realNode)}:${systemBin}`, SHELL: "/bin/zsh" },
      });
      expect(existsSync(join(home, ".varys"))).toBe(false);
      expect(existsSync(join(home, ".local"))).toBe(false);
      expect(existsSync(join(home, ".zshrc"))).toBe(false);
    }
  }, 60_000);

  it("puts ~/.local/bin on the PATH once, however often it runs", async () => {
    const first = await install(["--from", tarball]);
    const again = spawnSync("sh", [script, "--no-setup", "--from", tarball], {
      encoding: "utf8",
      env: {
        HOME: first.home,
        PATH: `${join(first.home, "system-bin")}:${systemBin}`,
        SHELL: "/bin/zsh",
        npm_config_cache: join(dir, "npm-cache"),
      },
    });
    expect(again.status).toBe(0);
    const zshrc = await readFile(join(first.home, ".zshrc"), "utf8");
    expect(zshrc.match(/Added by the Varys installer/g)).toHaveLength(1);
    expect(zshrc).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(first.out).toContain("Open a new terminal first");
  }, 60_000);

  it("keeps the settings of a Varys set up before, and doesn't start setup again", async () => {
    const first = await install(["--from", tarball]);
    await writeFile(join(first.home, ".varys", "config.json"), "{}\n");
    const again = spawnSync("sh", [script, "--from", tarball], {
      encoding: "utf8",
      env: { HOME: first.home, PATH: `${join(first.home, "system-bin")}:${systemBin}` },
    });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("your settings are as they were");
    expect(again.stdout).not.toContain("varys setup");
    expect(await readFile(join(first.home, ".varys", "config.json"), "utf8")).toBe("{}\n");
  }, 60_000);

  it("still offers setup when the first setup was stopped before its end", async () => {
    const first = await install(["--from", tarball]);
    await writeFile(join(first.home, ".varys", "config.json"), "{}\n");
    await writeFile(join(first.home, ".varys", "setup-unfinished"), "");
    const again = spawnSync("sh", [script, "--from", tarball], {
      encoding: "utf8",
      env: { HOME: first.home, PATH: `${join(first.home, "system-bin")}:${systemBin}` },
    });
    expect(again.status).toBe(0);
    expect(again.stdout).not.toContain("your settings are as they were");
    expect(again.stdout).toContain("varys setup");
  }, 60_000);

  it("leaves the shell's startup files alone when asked", async () => {
    const run = await install(["--from", tarball, "--no-modify-path"]);
    expect(run.code).toBe(0);
    expect(existsSync(join(run.home, ".zshrc"))).toBe(false);
    expect(run.out).toContain("~/.local/bin isn't on your PATH");
  }, 60_000);

  it("downloads Node for Varys alone when there is none, checked against its checksum", async () => {
    const run = await install(["--from", tarball], {
      node: false,
      env: { VARYS_NODE_MIRROR: await makeMirror() },
    });
    expect(run.out).toContain("Node 24 for Varys");
    expect(run.code).toBe(0);
    const node = join(run.home, ".varys", "node", "bin", "node");
    expect(await readFile(join(run.home, ".varys", "node-path"), "utf8")).toBe(`${node}\n`);
    expect(varys(run.home, "now")).toBe(`ran ${realNode} now\n`);
  }, 60_000);

  it("refuses a Node download whose checksum doesn't match", async () => {
    const run = await install(["--from", tarball], {
      node: false,
      env: { VARYS_NODE_MIRROR: await makeMirror(true) },
    });
    expect(run.code).toBe(1);
    expect(run.out).toContain("doesn't match its published checksum");
    expect(existsSync(join(run.home, ".varys", "node"))).toBe(false);
  }, 60_000);

  it("follows a download's redirect only to an https address", async () => {
    // A mirror whose every answer sends curl on to the same file over plain http.
    const files = fileURLToPath(await makeMirror());
    const server = spawn(realNode, [
      "-e",
      `const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
      const server = http.createServer((request, response) => {
        if (!request.url.startsWith("/files/")) {
          response.writeHead(302, { location: "http://127.0.0.1:" + server.address().port + "/files" + request.url });
          return response.end();
        }
        fs.createReadStream(path.join(process.argv[1], request.url.slice(6))).pipe(response);
      });
      server.listen(0, "127.0.0.1", () => console.log(server.address().port));`,
      files,
    ]);
    try {
      const port = await new Promise<string>((found) =>
        server.stdout.once("data", (chunk: Buffer) => found(chunk.toString().trim())),
      );
      const run = await install(["--from", tarball], {
        node: false,
        env: { VARYS_NODE_MIRROR: `http://127.0.0.1:${port}` },
      });
      expect(run.code).toBe(1);
      expect(run.out).toContain("couldn't reach");
      expect(existsSync(join(run.home, ".varys", "node"))).toBe(false);
    } finally {
      server.kill();
    }
  }, 60_000);

  it("installs nothing from npm while the package called @janykoulen/varys isn't this project's", async () => {
    // Downloaded on its own, as with curl, rather than run in a clone.
    const downloaded = join(dir, "downloaded-install.sh");
    await copyFile(script, downloaded);
    const run = await install([], {
      npmView: "git+https://github.com/someone-else/varys.git",
      script: downloaded,
    });
    expect(run.code).toBe(1);
    expect(run.out).toContain(
      "npm's package called @janykoulen/varys isn't Varys from github.com/JanyKoulen/Varys",
    );
    expect(run.out).toContain("git clone https://github.com/JanyKoulen/Varys.git");
    expect(existsSync(join(run.home, ".varys", "app"))).toBe(false);
  });

  it("says so when npm can't find Varys, such as with no internet connection", async () => {
    const downloaded = join(dir, "downloaded-install.sh");
    await copyFile(script, downloaded);
    const run = await install([], { npmView: "", script: downloaded });
    expect(run.code).toBe(1);
    expect(run.out).toContain("couldn't find Varys on npm. Check the internet connection");
    expect(existsSync(join(run.home, ".varys", "app"))).toBe(false);
  });

  it("builds and installs the clone it is run from, as ./install.sh there", async () => {
    const clone = await makeClone();
    const run = await install([], { script: join(clone, "install.sh") });
    expect(run.out).toContain("Building Varys in");
    expect(run.out).toContain("Varys 9.8.8 in ~/.varys/app");
    expect(run.code).toBe(0);
    expect(varys(run.home, "status")).toBe(`ran ${realNode} status\n`);
    // A copy of its own: the clone can change, or go, without breaking the installed Varys.
    expect(
      existsSync(
        join(run.home, ".varys", "app", "lib", "node_modules", "@janykoulen", "varys", "src"),
      ),
    ).toBe(false);
  }, 60_000);

  it("replaces the copy an older installer put there under the name varys", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    const app = join(home, ".varys", "app");
    const old = await mkdtemp(join(dir, "old-"));
    const manifest = { name: "varys", version: "9.8.6", bin: { varys: "main.js" } };
    await writeFile(join(old, "package.json"), JSON.stringify(manifest));
    await writeFile(join(old, "main.js"), ranCommand);
    const env = { ...process.env, PATH: `${dirname(realNode)}:${process.env.PATH ?? ""}` };
    execFileSync(realNpm, ["pack", "--pack-destination", old], { cwd: old, stdio: "ignore", env });
    const packed = join(old, "varys-9.8.6.tgz");
    execFileSync(realNpm, ["install", "--global", "--prefix", app, packed], {
      stdio: "ignore",
      env,
    });
    const run = spawnSync("sh", [script, "--no-setup", "--from", tarball], {
      encoding: "utf8",
      env: { HOME: home, PATH: `${dirname(realNode)}:${systemBin}`, SHELL: "/bin/zsh" },
    });
    expect(run.status).toBe(0);
    expect(existsSync(join(app, "lib", "node_modules", "varys"))).toBe(false);
    expect(existsSync(join(app, "bin", "varys"))).toBe(false);
    expect(varys(home, "status")).toBe(`ran ${realNode} status\n`);
  }, 60_000);

  it("leaves a varys command it didn't make where it is", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await writeFile(join(home, ".local", "bin", "varys"), "#!/bin/sh\necho mine\n");
    const run = spawnSync("sh", [script, "--no-setup", "--from", tarball], {
      encoding: "utf8",
      env: { HOME: home, PATH: `${dirname(realNode)}:${systemBin}` },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("isn't the installer's");
    expect(await readFile(join(home, ".local", "bin", "varys"), "utf8")).toContain("mine");
  });

  it("says which options there are", () => {
    const run = spawnSync("sh", [script, "--nope"], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("there is no option --nope");
    expect(spawnSync("sh", [script, "--help"], { encoding: "utf8" }).stdout).toContain("--from");
  });
});
