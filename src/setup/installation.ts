import { spawn } from "node:child_process";
import { access, constants, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { pathKey } from "../agents/environment.js";
import { programToStart, runCommand } from "../agents/process.js";
import { exists } from "../core/files.js";
import { isRecord } from "../core/unknown.js";
import { packageRoot } from "./plugin.js";

// How this copy of Varys came to be on the computer, which says how `varys update` updates it
// and what `varys uninstall` may take away: a git checkout is the user's own folder, a copy the
// installer made lives in ~/.varys, and npm or Homebrew keep track of their own.

/** The name Varys is published under on npm; the command it installs is still `varys`. */
export const npmPackage = "@janykoulen/varys";

/** How this copy of Varys was installed. */
export type Installation =
  /** A git checkout, such as a clone of the repository: updated with git, never deleted. */
  | { kind: "checkout"; root: string }
  /** By install.sh or install.ps1, in ~/.varys/app, with the `varys` command in ~/.local/bin. */
  | { kind: "installer"; root: string; folders: InstallerFolders }
  /** By `npm install -g`, under that prefix. */
  | { kind: "npm"; root: string; prefix: string }
  | { kind: "homebrew"; root: string }
  /** Run by `npx @janykoulen/varys`, from npm's cache. */
  | { kind: "npx"; root: string }
  /** Anywhere else, e.g. as a package inside another project. */
  | { kind: "elsewhere"; root: string };

/** Where the installers put things; see install.sh and install.ps1, which say the same. */
export interface InstallerFolders {
  /** The npm prefix Varys is installed under. */
  app: string;
  /** The copy of Varys itself. */
  package: string;
  /** The Node.js downloaded for Varys alone, when the computer had none. */
  node: string;
  /** The `varys` command a terminal runs. */
  launcher: string;
  /** Every file of the `varys` command: on Windows, varys.cmd and a script for Git Bash. */
  launchers: string[];
}

export function installerFolders(
  varysHome: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): InstallerFolders {
  const app = join(varysHome, "app");
  const binDir = env.VARYS_BIN_DIR || join(env.HOME || homedir(), ".local", "bin");
  const script = join(binDir, "varys");
  if (platform === "win32") {
    const cmd = join(binDir, "varys.cmd");
    return {
      app,
      // npm puts a global package in <prefix>\node_modules on Windows.
      package: join(app, "node_modules", npmPackage),
      node: join(varysHome, "node"),
      launcher: cmd,
      launchers: [cmd, script],
    };
  }
  return {
    app,
    package: join(app, "lib", "node_modules", npmPackage),
    node: join(varysHome, "node"),
    launcher: script,
    launchers: [script],
  };
}

/** What the installers write into files that aren't their own, so they can be found again. */
export const installerMarker = "Varys installer";

async function real(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

/** How the copy of Varys at `root` (by default, this one) was installed. */
export async function findInstallation(
  varysHome: string,
  {
    root = packageRoot(),
    env = process.env,
    platform = process.platform,
  }: { root?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<Installation> {
  if (await exists(join(root, ".git"))) return { kind: "checkout", root };
  const folders = installerFolders(varysHome, env);
  const here = await real(root);
  if (here === (await real(folders.package))) return { kind: "installer", root, folders };
  if (here.includes(`${sep}Cellar${sep}varys${sep}`)) return { kind: "homebrew", root };
  if (here.includes(`${sep}_npx${sep}`)) return { kind: "npx", root };
  // npm puts a global package in <prefix>/lib/node_modules, or <prefix>/node_modules on Windows,
  // and a scoped one such as Varys a folder deeper, in node_modules/@scope.
  const parent = dirname(root);
  const modules = basename(parent).startsWith("@") ? dirname(parent) : parent;
  if (basename(modules) === "node_modules") {
    const lib = dirname(modules);
    if (basename(lib) === "lib") return { kind: "npm", root, prefix: dirname(lib) };
    // A project's own node_modules looks the same on Windows; only a global install puts the
    // command beside it, where a project's goes in node_modules/.bin.
    if (platform === "win32" && (await exists(join(lib, "varys.cmd")))) {
      return { kind: "npm", root, prefix: lib };
    }
  }
  return { kind: "elsewhere", root };
}

/** Whether a terminal with this `env` finds a `varys` command on its PATH. */
async function varysOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const names =
    platform === "win32" ? ["varys.cmd", "varys.exe", "varys.bat", "varys.ps1"] : ["varys"];
  // `npx varys` runs with npm's own folders first on the PATH, one of which has a `varys` it
  // made for that run alone; the terminal it was typed in has none of them.
  const folders = (env[pathKey(env)] ?? "")
    .split(delimiter)
    .filter((folder) => folder !== "" && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(folder));
  const runs = (file: string) =>
    access(file, constants.X_OK).then(
      () => true,
      () => false,
    );
  for (const folder of folders) {
    for (const name of names) if (await runs(join(folder, name))) return true;
  }
  return false;
}

/** Why the user's terminal has no `varys` command. */
export type MissingCommand = "clone" | "new terminal";

/**
 * Why the user's terminal has no `varys` command, when it has none: a clone run with `npx varys`
 * never made one, and install.sh's is on the PATH only in a terminal opened after it added it.
 */
export async function missingVarysCommand(
  installation: Installation,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<MissingCommand | undefined> {
  if (await varysOnPath(env, platform)) return undefined;
  if (installation.kind === "checkout") return "clone";
  if (installation.kind === "installer" && (await exists(installation.folders.launcher))) {
    return "new terminal";
  }
  return undefined;
}

/** The version in the package.json at `root`, read afresh, as after an update. */
export async function versionAt(root: string): Promise<string | undefined> {
  try {
    const manifest: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    return isRecord(manifest) && typeof manifest.version === "string"
      ? manifest.version
      : undefined;
  } catch {
    return undefined;
  }
}

/** The repository the npm package must come from to be this project's. */
const repository = "github.com/JanyKoulen/Varys";

/** The newest Varys on npm, or why there is none to have. */
export type Newest = { version: string } | { problem: "not published" | "unreachable" };

/**
 * The environment npm runs in for Varys: the Node running Varys comes first on the PATH, so npm
 * and the packages' install scripts use it, and onnxruntime-node skips the NVIDIA GPU libraries
 * it would download on Linux, which Varys never uses.
 */
export function npmEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Windows spells it Path; a second PATH beside it would leave which one wins to chance.
  const key = pathKey(env);
  return {
    ...env,
    [key]: [dirname(process.execPath), env[key]].filter(Boolean).join(delimiter),
    ONNXRUNTIME_NODE_INSTALL: "skip",
  };
}

/** Runs a command quietly; resolves with its exit code and what it printed. */
export type Capture = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ code: number | null; stdout: string }>;

const capture: Capture = async (command, args, env) => {
  const result = await runCommand(command, args, { cwd: homedir(), env, timeoutMs: 60_000 });
  return { code: result.spawnError === undefined ? result.exitCode : null, stdout: result.stdout };
};

/**
 * Asks npm for the newest Varys. A package of that name that comes from another repository,
 * such as one on another registry, doesn't count.
 */
export async function newestPublished(
  env: NodeJS.ProcessEnv,
  run: Capture = capture,
): Promise<Newest> {
  const asked = await run("npm", ["view", npmPackage, "version", "repository.url", "--json"], env);
  if (asked.code !== 0) {
    return {
      problem: /E404|not in this registry/.test(asked.stdout) ? "not published" : "unreachable",
    };
  }
  let answer: unknown;
  try {
    answer = JSON.parse(asked.stdout);
  } catch {
    return { problem: "unreachable" };
  }
  if (!isRecord(answer)) return { problem: "unreachable" };
  const { version } = answer;
  const from = answer["repository.url"];
  if (typeof from !== "string" || !from.includes(repository)) return { problem: "not published" };
  return typeof version === "string" ? { version } : { problem: "unreachable" };
}

/** Runs a command where the user sees it, as npm's progress; resolves with its exit code. */
export type RunVisibly = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<number | null>;

export const runVisibly: RunVisibly = (command, args, env) =>
  new Promise((resolve) => {
    const program = programToStart(command, args, env);
    const child = spawn(program.command, program.args, { env, stdio: "inherit" });
    child.on("error", () => resolve(null));
    child.on("exit", (code) => resolve(code));
  });
