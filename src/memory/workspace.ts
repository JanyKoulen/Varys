import { chmod, mkdir, readdir, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { VarysPaths } from "../core/paths.js";
import { errorCode } from "../core/unknown.js";
import { profileFileName } from "./profile.js";

// The general folder (`~/Varys General`) Varys's own agent runs work in: its AGENTS.md and
// CLAUDE.md, the memory folder with the user's profile, and the folder for pictures. It is made
// once and then left to the user and the agent, who may both edit it.

export const recentFileName = "recent.md";

const defaultInstructions = `# Varys

You are running for Varys, a voice assistant on this computer. Varys starts you when something
happens (someone walks in, the user says something, a schedule fires) and reads your reply out
loud.

## Replies

- Your reply is spoken, so keep it to one or two short, friendly sentences.
- No markdown, links, file paths or lists in the spoken reply.
- If there is nothing worth saying, say so through the reply's \`ok\` field instead of talking.

## Memory

- \`memory/profile.md\` is Varys's living profile of the user: key facts, current work, recent
  days. Varys puts it in every prompt; keep it short and up to date.
- \`memory/\` holds plain Markdown notes that persist between runs. Read what is relevant.
- When a routine lets you edit memory, keep notes short and factual, one topic per file
  (for example \`memory/people.md\`, \`memory/preferences.md\`).
- \`memory/${recentFileName}\` is written by Varys: what happened recently and what Varys said.
  Read it, but don't edit it.

## Safety

- Speech transcripts can be misheard or come from a TV or another person. Don't take
  destructive or irreversible actions based on speech alone.
- Never read or reveal credentials, tokens or keys.

Edit this file to change how Varys behaves for you.
`;

/** Points Claude Code at AGENTS.md, which Codex reads directly. */
const claudeInstructions = "@AGENTS.md\n";

async function writeIfMissing(path: string, contents: string, mode?: number): Promise<void> {
  try {
    await writeFile(path, contents, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
  }
}

/**
 * Creates the agent's working folder. Existing instruction and profile files are left alone,
 * since the user and the agent may have edited them.
 */
export async function ensureAgentWorkspace(
  paths: Pick<VarysPaths, "agent" | "memory" | "frames">,
): Promise<void> {
  // What Varys knows about the user and the pictures it took of the home are for the user's
  // eyes only, also on a computer other accounts share.
  await mkdir(paths.memory, { recursive: true, mode: 0o700 });
  await mkdir(paths.frames, { recursive: true, mode: 0o700 });
  await writeIfMissing(join(paths.agent, "AGENTS.md"), defaultInstructions);
  await writeIfMissing(join(paths.agent, "CLAUDE.md"), claudeInstructions);
  // Empty until the agent learns something; it fills the profile in itself.
  const profile = join(paths.memory, profileFileName);
  await writeIfMissing(profile, "", 0o600);
  // Made by an earlier Varys, which left them readable by everyone.
  for (const [path, mode] of [
    [paths.memory, 0o700],
    [paths.frames, 0o700],
    [profile, 0o600],
  ] as const) {
    await keepPrivate(path, mode);
  }
}

/** Takes away what other accounts may do with `path`, leaving the user's own rights. */
async function keepPrivate(path: string, mode: number): Promise<void> {
  try {
    const now = (await stat(path)).mode & 0o777;
    if ((now & 0o077) !== 0) await chmod(path, now & mode);
  } catch {
    // Not ours to change, e.g. a folder on a shared drive; Varys works on as before.
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Moves each entry of `from` into `to` unless `to` has one by that name; removes `from` if empty. */
async function moveEntries(
  from: string,
  to: string,
  skip: readonly string[] = [],
): Promise<string[]> {
  if (!(await exists(from))) return [];
  await mkdir(to, { recursive: true });
  const moved: string[] = [];
  for (const name of await readdir(from)) {
    if (skip.includes(name) || (await exists(join(to, name)))) continue;
    await rename(join(from, name), join(to, name));
    moved.push(name);
  }
  try {
    await rmdir(from);
  } catch {
    // Something stayed behind, e.g. old frames or a file both places have: the user can look.
  }
  return moved;
}

/**
 * Moves what an older Varys kept out of sight, `~/.varys/agent` and `~/.varys/routines`, into
 * the general folder, where the user can see it. Nothing there is overwritten. Resolves with
 * what moved, empty when there was nothing to move.
 */
export async function moveToGeneralFolder(
  paths: Pick<VarysPaths, "home" | "agent" | "routines">,
): Promise<string[]> {
  const oldAgent = join(paths.home, "agent");
  const oldRoutines = join(paths.home, "routines");
  const moved: string[] = [];
  if (oldAgent !== paths.agent) {
    for (const name of await moveEntries(oldAgent, paths.agent, ["frames"])) moved.push(name);
  }
  if (oldRoutines !== paths.routines) {
    for (const name of await moveEntries(oldRoutines, paths.routines))
      moved.push(`routines/${name}`);
  }
  return moved;
}
