import { realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { varysToolName } from "../core/varys-tools.js";

// Some "Allow?" prompts aren't worth a spoken question: Claude cleaning up a scratch file it
// put in the temp folder, or Varys's own `say`. The PermissionRequest hook answers those
// itself. Everything else, and anything this can't read with certainty, is asked as before.
// Nothing outside the system's temp folders is ever allowed here, so a delete of the user's
// own files always asks.

/** Commands that only make or remove files, allowed when every path is in a temp folder. */
const fileCommands = new Set(["rm", "rmdir", "unlink", "mkdir", "touch"]);
/** Varys's own tools that can't do anything the user didn't already hear. */
const quietTools = new Set(["say", "ask"]);
/** Anything that makes a command more than one plain call: pipes, chains, redirects, $(…). */
const shellSyntax = /[;&|<>`$(){}[\]\\\n\r!~#=]/;

/**
 * What the shell still reads inside double quotes: `$(…)`, `$VAR`, backticks and escapes. Only
 * single quotes keep everything as it is.
 */
const expandedInDoubleQuotes = /[$`\\!]/;

/** Splits one plain command into words, with simple quotes. Undefined when it isn't plain. */
export function plainWords(command: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (const char of command) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && expandedInDoubleQuotes.test(char)) return undefined;
      else word = (word ?? "") + char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
      continue;
    }
    if (char === " " || char === "\t") {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    if (shellSyntax.test(char)) return undefined;
    word = (word ?? "") + char;
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

async function real(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/** Whether the file has more than one name, so changing it changes a file elsewhere too. */
async function linkedElsewhere(path: string): Promise<boolean> {
  try {
    return (await stat(path)).nlink > 1;
  } catch {
    // Not there yet: Write makes a new file.
    return false;
  }
}

/**
 * The system's temp folders, as real paths: on a Mac, /tmp is /private/tmp. A TMPDIR set to the
 * home folder, or to a folder that holds it, doesn't count: the user's own files would be in it.
 */
export async function tempRoots(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string[]> {
  const candidates = [tmpdir(), "/tmp", ...(env.TMPDIR === undefined ? [] : [env.TMPDIR])];
  const [roots, realHome] = await Promise.all([Promise.all(candidates.map(real)), real(home)]);
  const ownFiles = (root: string) =>
    [home, realHome].some((path) => path === root || path?.startsWith(`${root}${sep}`));
  return [
    ...new Set(
      roots.filter((root): root is string => root !== undefined && root !== "/" && !ownFiles(root)),
    ),
  ];
}

/**
 * Whether `path` is strictly inside one of `roots`, after symlinks: a link in /tmp that points
 * at the user's home doesn't count. A path that doesn't exist yet is judged by its folder.
 */
export async function inTemp(path: string, cwd: string, roots: string[]): Promise<boolean> {
  if (path === "" || /[*?]/.test(dirname(path))) return false;
  // The system follows a link before "..", so "/tmp/link/../notes" can be anywhere the link
  // goes, while resolve() below would read it as /tmp/notes.
  if (path.split(/[\\/]/).includes("..")) return false;
  const full = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  const name = basename(full);
  if (name === "" || name === "." || name === "..") return false;
  const exists = await real(full);
  const folder = await real(dirname(full));
  const target = exists ?? (folder === undefined ? undefined : resolve(folder, name));
  if (target === undefined || folder === undefined) return false;
  const inside = (path: string) => roots.some((root) => path.startsWith(`${root}${sep}`));
  // A pattern only within a folder of its own: "rm /tmp/*" would empty the whole temp folder.
  if (/[*?]/.test(name)) return exists === undefined && inside(folder);
  return inside(target);
}

/**
 * Why a permission request can be allowed without asking, or undefined to ask the user.
 * Allows a plain `rm`, `rmdir`, `unlink`, `mkdir` or `touch`, or a Write or Edit, when every
 * path is inside a temp folder; and Varys's own `say` and `ask`.
 */
export async function autoAllowed(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string | undefined,
  roots: string[],
): Promise<string | undefined> {
  if (quietTools.has(varysToolName(toolName) ?? "")) return "Varys's own tool";
  if (roots.length === 0) return undefined;
  const where = cwd ?? process.cwd();
  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    const path = input.file_path;
    if (typeof path !== "string" || /[*?]/.test(path)) return undefined;
    if (!(await inTemp(path, where, roots))) return undefined;
    // A file with another name elsewhere, a hard link, is changed there too.
    return (await linkedElsewhere(isAbsolute(path) ? path : resolve(where, path)))
      ? undefined
      : "a file in the temp folder";
  }
  if (toolName !== "Bash" || typeof input.command !== "string") return undefined;
  const words = plainWords(input.command.trim());
  const [name, ...rest] = words ?? [];
  if (name === undefined || !fileCommands.has(name)) return undefined;
  // Flags first, as usual; after "--" everything is a path.
  const paths: string[] = [];
  let flags = true;
  for (const word of rest) {
    if (flags && word === "--") {
      flags = false;
      continue;
    }
    if (flags && /^-[a-zA-Z]+$/.test(word)) continue;
    if (word.startsWith("-") && flags) return undefined;
    paths.push(word);
  }
  if (paths.length === 0) return undefined;
  for (const path of paths) {
    if (!(await inTemp(path, where, roots))) return undefined;
  }
  return "only files in the temp folder";
}
