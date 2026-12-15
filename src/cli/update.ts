import { join } from "node:path";
import { UsageError } from "../core/output.js";
import { errorMessage } from "../core/unknown.js";
import {
  findInstallation,
  type Installation,
  type Newest,
  newestPublished,
  npmEnvironment,
  npmPackage,
  type RunVisibly,
  runVisibly,
  versionAt,
} from "../setup/installation.js";
import { checkoutUpdate, checkoutVersion } from "../setup/version.js";
import type { CommandContext } from "./command.js";
import { stopRunningVarys } from "./stop-varys.js";

export interface UpdateOptions {
  /** What to install instead of the newest Varys on npm, e.g. a .tgz from `npm pack`. */
  from?: string;
  /** How this copy was installed; found out unless given, for tests. */
  installation?: Installation;
  newest?: (env: NodeJS.ProcessEnv) => Promise<Newest>;
  run?: RunVisibly;
  /** The system to update on; this one unless given, for tests. */
  platform?: NodeJS.Platform;
}

/**
 * Updates this copy of Varys the way it was installed: the installer's copy by running its
 * install.sh or install.ps1 again, an npm one with npm, Homebrew's with Homebrew. A git checkout
 * is the user's own folder, so it only says the commands. Resolves with the exit code.
 */
export async function updateVarys(context: CommandContext, options: UpdateOptions = {}) {
  const { output, env, paths } = context;
  const installation = options.installation ?? (await findInstallation(paths.home, { env }));
  const { root } = installation;
  switch (installation.kind) {
    case "checkout":
      return updateCheckout(context, root);
    case "npx":
      output.out(
        `\`npx ${npmPackage}@latest\` runs the newest Varys; \`npx ${npmPackage}\` may run the one npx keeps.`,
      );
      return 0;
    case "elsewhere":
      output.err(
        `This Varys is a package inside another project, in ${root}. Update it there with npm.`,
      );
      return 1;
    case "homebrew":
      if (options.from !== undefined) {
        throw new UsageError("Homebrew installed this Varys: `brew upgrade varys` updates it.");
      }
      return install(context, options, installation, ["brew", "upgrade", "varys"]);
    case "installer":
    case "npm": {
      const before = await versionAt(root);
      let spec = options.from;
      if (spec === undefined) {
        const newest = await (options.newest ?? newestPublished)(npmEnvironment(env));
        if ("problem" in newest) {
          output.err(
            newest.problem === "not published"
              ? "npm has no Varys from github.com/JanyKoulen/Varys, so there is nothing newer to get. `varys update --from <file>` installs a copy made with `npm pack`."
              : "Couldn't ask npm for the newest Varys. Check the internet connection and try again.",
          );
          return 1;
        }
        if (newest.version === before) {
          output.out(`Varys ${before} is the newest.`);
          return 0;
        }
        spec = `${npmPackage}@${newest.version}`;
      }
      const words =
        installation.kind === "installer"
          ? installerRun(root, spec, options.platform ?? process.platform)
          : ["npm", "install", "--global", "--prefix", installation.prefix, "--no-fund", spec];
      return install(context, options, installation, words);
    }
  }
}

/** The installer that made this copy, run again to install `spec` over it. */
function installerRun(root: string, spec: string, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") {
    return ["sh", join(root, "install.sh"), "--no-setup", "--no-modify-path", "--from", spec];
  }
  // Bypass: PowerShell's script policy refuses any .ps1 file on many computers.
  const script = join(root, "install.ps1");
  const flags = ["-NoSetup", "-NoModifyPath", "-From", spec];
  return ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...flags];
}

async function updateCheckout(context: CommandContext, root: string): Promise<number> {
  const { output, env } = context;
  const version = await (context.version ?? (() => checkoutVersion({ env, fetch: true })))();
  if (version === undefined) {
    output.out(`This Varys is a git checkout, in ${root}. Update it there with git.`);
    return 0;
  }
  if (version.fetched && version.behind === 0) {
    output.out(`This copy of Varys, ${version.commit}, is the newest.`);
    return 0;
  }
  output.out(
    `This Varys is a git checkout, which you update yourself. Then start it again:\n  ${checkoutUpdate(version)}`,
  );
  return 0;
}

/** Stops a running Varys, runs the update and says what changed. */
async function install(
  { output, env, client }: CommandContext,
  options: UpdateOptions,
  { root }: Installation,
  [command = "", ...args]: string[],
): Promise<number> {
  const before = await versionAt(root);
  // A running Varys would go on with the old code, half of it replaced underneath it.
  let stopped: Awaited<ReturnType<typeof stopRunningVarys>>;
  try {
    stopped = await stopRunningVarys(client);
  } catch (error) {
    output.err(`Couldn't stop Varys for the update: ${errorMessage(error)}`);
    return 1;
  }
  if (stopped === "stopping") {
    output.err("Varys is still stopping. Press Ctrl+C where it runs, then update again.");
    return 1;
  }
  if (stopped === "stopped") output.out("Stopped Varys for the update.");
  const code = await (options.run ?? runVisibly)(command, args, npmEnvironment(env));
  if (code !== 0) {
    output.err(`The update didn't finish: what ${command} printed above says why.`);
    return 1;
  }
  const after = await versionAt(root);
  output.out(
    before === after
      ? `Varys ${after} is installed again.`
      : `Updated Varys from ${before} to ${after}.`,
  );
  if (stopped === "stopped") output.out("Start it again with `varys start`.");
  output.out("Restart your agents' open sessions, so they use the new Varys too.");
  return 0;
}
