import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isWithin } from "../core/paths.js";
import { errorMessage } from "../core/unknown.js";
import {
  findInstallation,
  type Installation,
  npmEnvironment,
  npmPackage,
  type RunVisibly,
  runVisibly,
} from "../setup/installation.js";
import type { Exec } from "../setup/plugin.js";
import { readAuthority, type TrustTools, trustState, untrustHere } from "../setup/trust.js";
import { disconnectAllAgents, removeInstallerFiles } from "../setup/uninstall.js";
import { askYesNo } from "./ask-yes-no.js";
import type { CommandContext } from "./command.js";
import { stopRunningVarys } from "./stop-varys.js";

export interface UninstallOptions {
  /** Also delete ~/.varys: settings, keys, downloaded models, logs. */
  all: boolean;
  /** Don't ask first. */
  yes: boolean;
  /** How this copy was installed; found out unless given, for tests. */
  installation?: Installation;
  userHome?: string;
  exec?: Exec;
  run?: RunVisibly;
  /** Asks the person at the terminal; resolves with whether they said yes. */
  confirm?: (question: string) => Promise<boolean>;
  /** How this computer's trust in Varys's certificate is checked and taken away, for tests. */
  trust?: TrustTools;
}

/**
 * Takes Varys off this computer: stops it, takes it out of every agent, and removes the program
 * the way it was installed. The user's settings and models in ~/.varys stay unless `all`, and
 * their routines and profile in ~/Varys General always do. Resolves with the exit code.
 */
export async function uninstallVarys(context: CommandContext, options: UninstallOptions) {
  const { output, env, paths, client } = context;
  const say = output.out;
  const installation = options.installation ?? (await findInstallation(paths.home, { env }));
  const userHome = options.userHome ?? homedir();
  const what = options.all
    ? `Varys, with its settings, keys and models in ${paths.home}`
    : "Varys from this computer and from your agents";

  if (!options.yes) {
    if (context.interactive !== true) {
      output.err(
        "Nothing was removed: there is no terminal to ask at. `varys uninstall --yes` removes Varys without asking.",
      );
      return 2;
    }
    if (!(await (options.confirm ?? askYesNo)(`Remove ${what}?`))) {
      say("Nothing was removed.");
      return 1;
    }
  }

  try {
    const stopped = await stopRunningVarys(client);
    if (stopped === "stopping") {
      output.err("Varys is still stopping. Press Ctrl+C where it runs, then uninstall again.");
      return 1;
    }
    if (stopped === "stopped") say("Stopped Varys.");
  } catch (error) {
    output.err(`Couldn't stop Varys: ${errorMessage(error)}`);
    return 1;
  }

  let problems = await disconnectAllAgents({
    env,
    userHome,
    exec: options.exec ?? (await import("../setup/setup.js")).defaultExec,
    say,
  });
  problems += await removeProgram(context, options, installation, userHome);

  if (options.all) {
    problems += await forgetCertificate(paths.home, say, options.trust);
    await removeVarysHome(paths);
    say(`Removed ${paths.home}: settings, keys, models and logs.`);
  }
  say("");
  say(
    problems === 0 ? "Varys is uninstalled." : "Varys is uninstalled, except for the lines above.",
  );
  const kept = [
    ...(options.all ? [] : [`your settings, keys and models in ${paths.home}`]),
    `your routines and profile in ${paths.agent}`,
  ];
  say(`Kept ${kept.join(", and ")}. Delete them yourself if you don't need them.`);
  return problems === 0 ? 0 : 1;
}

/**
 * Takes Varys's certificate out of this computer's trust before the certificate itself is
 * deleted, since afterwards nothing names what to take out. Phones that trust it keep it: only
 * their own settings remove it. Resolves with the number of problems.
 */
async function forgetCertificate(
  home: string,
  say: (line: string) => void,
  tools?: TrustTools,
): Promise<number> {
  if ((await readAuthority(home).catch(() => undefined)) === undefined) return 0;
  let problems = 0;
  if ((await trustState(home, tools)) === "trusted") {
    const outcome = await untrustHere(home, tools);
    say(outcome.message);
    if (!outcome.ok) problems = 1;
  }
  say(
    "A phone that trusts Varys's certificate keeps it until you remove it in the phone's settings.",
  );
  return problems;
}

/**
 * Removes Varys's home, but for the user's routines, profile and photos, which are kept: with
 * VARYS_HOME set, they live inside it.
 */
async function removeVarysHome(paths: CommandContext["paths"]): Promise<void> {
  const kept = [paths.agent, paths.photos].filter(
    (folder) => isWithin(paths.home, folder) && existsSync(folder),
  );
  if (kept.length === 0) {
    await rm(paths.home, { recursive: true, force: true });
    return;
  }
  const names = await readdir(paths.home).catch(() => []);
  for (const name of names) {
    const entry = join(paths.home, name);
    if (kept.some((folder) => isWithin(entry, folder))) continue;
    await rm(entry, { recursive: true, force: true });
  }
}

/** Removes the program itself the way it came; resolves with the number of problems. */
async function removeProgram(
  { output, env, paths }: CommandContext,
  options: UninstallOptions,
  installation: Installation,
  userHome: string,
): Promise<number> {
  const run = options.run ?? runVisibly;
  const say = output.out;
  switch (installation.kind) {
    case "installer":
      return removeInstallerFiles({
        folders: installation.folders,
        varysHome: paths.home,
        userHome,
        env,
        say,
      });
    case "npm": {
      const args = ["uninstall", "--global", "--prefix", installation.prefix, npmPackage];
      if ((await run("npm", args, npmEnvironment(env))) === 0) {
        say("Removed Varys with npm.");
        return 0;
      }
      say(`npm couldn't remove Varys: \`npm ${args.join(" ")}\` tries again.`);
      return 1;
    }
    case "homebrew":
      if ((await run("brew", ["uninstall", "varys"], env)) === 0) return 0;
      say("Homebrew couldn't remove Varys: `brew uninstall varys` tries again.");
      return 1;
    case "checkout":
      say(`This Varys is a git checkout, your own folder: delete ${installation.root} yourself.`);
      return 0;
    case "npx":
      return 0;
    case "elsewhere":
      say(`This Varys is a package inside another project, in ${installation.root}.`);
      return 0;
  }
}
