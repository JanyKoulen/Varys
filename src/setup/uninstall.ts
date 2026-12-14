import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateFile } from "../core/files.js";
import { errorMessage } from "../core/unknown.js";
import { hookLocations, updateHooks } from "./hooks.js";
import { type InstallerFolders, installerMarker } from "./installation.js";
import { connectMoreAgents } from "./more-agents.js";
import { claudePluginId, type Exec, isCopiedSkill } from "./plugin.js";

// What `varys uninstall` undoes: everything setup connected to the user's agents, and the files
// install.sh made. The user's own things stay: their settings, routines and profile, and any
// line in a file that Varys didn't add.

export interface DisconnectAllOptions {
  env: NodeJS.ProcessEnv;
  userHome: string;
  exec: Exec;
  say: (line: string) => void;
}

/**
 * Takes Varys out of every agent setup connected: the Claude Code plugin and its marketplace,
 * the MCP servers, the hooks, the copied skills, and Gemini CLI, Cursor and OpenCode. Agents that
 * aren't installed are skipped. Resolves with the number of problems.
 */
export async function disconnectAllAgents({
  env,
  userHome,
  exec,
  say,
}: DisconnectAllOptions): Promise<number> {
  if ((await exec("claude", ["plugin", "uninstall", claudePluginId, "--scope", "user"])) === 0) {
    say("Took the Varys plugin out of Claude Code.");
  }
  await exec("claude", ["plugin", "marketplace", "remove", "varys"]);
  if ((await exec("claude", ["mcp", "remove", "--scope", "user", "varys"])) === 0) {
    say("Took the varys MCP server out of Claude Code.");
  }
  if ((await exec("codex", ["mcp", "remove", "varys"])) === 0) {
    say("Took the varys MCP server out of Codex.");
  }
  // Only what changed: "none to remove" for each agent would bury what did.
  const changes = (line: string) => {
    if (!line.includes("none to remove")) say(line);
  };
  let problems = await updateHooks({ locations: hookLocations(env, userHome), say: changes });
  problems += (await connectMoreAgents({ userHome, say: changes })).problems;
  for (const skill of [
    join(userHome, ".claude", "skills", "varys"),
    join(userHome, ".agents", "skills", "varys"),
  ]) {
    if (!(await isCopiedSkill(skill))) continue;
    await rm(skill, { recursive: true, force: true });
    say(`Took the varys skill out of ${skill}.`);
  }
  return problems;
}

/** The files a shell reads at start, where install.sh may have put Varys's PATH line. */
function shellProfiles(home: string, env: NodeJS.ProcessEnv): string[] {
  return [
    join(env.ZDOTDIR || home, ".zshrc"),
    join(home, ".bashrc"),
    join(home, ".bash_profile"),
    join(home, ".profile"),
  ];
}

/** Fish reads this file of install.sh's whole. */
function fishProfile(home: string): string {
  return join(home, ".config", "fish", "conf.d", "varys.fish");
}

/** `text` without the lines install.sh added, and the blank line it put before each. */
export function withoutInstallerLines(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (!line.includes(`Added by the ${installerMarker}`)) {
      kept.push(line);
    } else if (kept.at(-1) === "") {
      kept.pop();
    }
  }
  return kept.join("\n");
}

export interface InstallerRemoval {
  folders: InstallerFolders;
  /** Varys's own folder, ~/.varys. */
  varysHome: string;
  userHome: string;
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
}

/**
 * Removes what install.sh or install.ps1 made: the copy of Varys, the Node it downloaded, the
 * `varys` command and the PATH line in the shell's startup files. A `varys` command or a line it
 * didn't write stays, and so does ~\.local\bin on a Windows user's PATH, where Claude Code keeps
 * its own command too. Resolves with the number of problems.
 */
export async function removeInstallerFiles({
  folders,
  varysHome,
  userHome,
  env,
  say,
}: InstallerRemoval): Promise<number> {
  let problems = 0;
  for (const file of folders.launchers) {
    const launcher = await readFile(file, "utf8").catch(() => undefined);
    if (launcher?.includes(installerMarker) === true) {
      await rm(file, { force: true });
      say(`Removed the varys command, ${file}.`);
    }
  }
  for (const profile of shellProfiles(userHome, env)) {
    const text = await readFile(profile, "utf8").catch(() => undefined);
    if (text === undefined || !text.includes(installerMarker)) continue;
    try {
      // Whole or not at all: a full disk must not leave the user's shell profile cut short.
      const { mode } = await stat(profile);
      await writePrivateFile(profile, withoutInstallerLines(text), mode & 0o777);
      say(`Took Varys's PATH line out of ${profile}.`);
    } catch (error) {
      problems += 1;
      say(`Couldn't take Varys's PATH line out of ${profile}: ${errorMessage(error)}`);
    }
  }
  const fish = fishProfile(userHome);
  if ((await readFile(fish, "utf8").catch(() => "")).includes(installerMarker)) {
    await rm(fish, { force: true });
    say(`Removed ${fish}.`);
  }
  // The Mac audio helper setup built, and where the varys command found Node: both go with it.
  for (const path of [join(varysHome, "bin"), join(varysHome, "node-path")]) {
    await rm(path, { recursive: true, force: true });
  }
  await rm(folders.node, { recursive: true, force: true });
  await rm(folders.app, { recursive: true, force: true });
  say(`Removed Varys itself, ${folders.app}.`);
  return problems;
}
