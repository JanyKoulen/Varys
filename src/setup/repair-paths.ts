import { existsSync, realpathSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { errorMessage } from "../core/unknown.js";
import { hookLocations } from "./hooks.js";
import { moreAgentFiles } from "./more-agents.js";

// Setup writes the command that runs Varys into each agent's settings: its hooks, its MCP
// server, its plugin. That command names a Node and a copy of Varys by their full paths, and a
// Node update (Homebrew, nvm) or a Varys update (Homebrew keeps each version in its own folder)
// takes the old ones away: the hooks then fail without a word, and Varys no longer hears what
// sessions do. So the command names Homebrew's own folders where it can, which stay across
// updates, and Varys mends any settings file that names a Node or a copy of Varys that is gone,
// each time it starts. Home Assistant does the like when a device turns up at a new address:
// the entry it already has is brought up to date, rather than the user setting it up again.

/**
 * The path a Homebrew program keeps across its updates: `/opt/homebrew/opt/node/bin/node` for
 * `/opt/homebrew/Cellar/node/23.1.0/bin/node`, when that link leads to the same file. Any other
 * path is given back as it is.
 */
export function lastingPath(path: string): string {
  const cellar = /^(.*)[\\/]Cellar[\\/]([^\\/]+)[\\/][^\\/]+[\\/](.+)$/.exec(path);
  if (cellar === null) return path;
  const [, prefix, formula, rest] = cellar;
  const lasting = join(prefix ?? "", "opt", formula ?? "", rest ?? "");
  try {
    return existsSync(lasting) && realpathSync(lasting) === realpathSync(path) ? lasting : path;
  } catch {
    return path;
  }
}

/** The settings files Varys's setup writes the command that runs it into. */
export function agentSettingsFiles(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string[] {
  const hooks = hookLocations(env, home);
  const more = moreAgentFiles(home);
  return [
    hooks.claudeSettings,
    join(home, ".claude.json"),
    hooks.codexConfig,
    hooks.codexHooks,
    more.geminiSettings,
    more.cursorMcp,
    more.cursorHooks,
    more.openCodePlugin,
    join(home, ".config", "opencode", "opencode.json"),
    join(home, ".config", "opencode", "opencode.jsonc"),
  ];
}

/** The strings in a JSON or TOML file, as they read once unquoted. */
function quotedStrings(text: string): { value: string; at: number }[] {
  const found: { value: string; at: number }[] = [];
  for (const match of text.matchAll(/"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g)) {
    const single = match[2];
    if (single !== undefined) {
      found.push({ value: single, at: match.index });
      continue;
    }
    try {
      found.push({ value: JSON.parse(`"${match[1] ?? ""}"`) as string, at: match.index });
    } catch {
      // Not a string JSON reads, e.g. a TOML escape: it names no path Varys wrote.
    }
  }
  return found;
}

/** Paths in a string: each run of characters up to a space or a quote, starting with / or C:\. */
function pathsIn(value: string): string[] {
  return [...value.matchAll(/(?:^|[\s=])((?:[A-Za-z]:[\\/]|\/|file:\/\/)[^\s"']+)/g)].flatMap(
    (match) => (match[1] === undefined ? [] : [match[1]]),
  );
}

/**
 * A file of a copy of Varys that setup names: its command line, `…/dist/cli/main.js`, or its
 * plugin for OpenCode. The part before `dist` is the copy.
 */
const VARYS_FILE = /^(.*)([\\/]dist[\\/](?:cli[\\/]main|opencode[\\/]plugin)\.js)$/;
/** A Node: `…/bin/node`, `…\node.exe`. */
const NODE = /^node(?:\.exe)?$/i;
/** How near a Node must be to Varys's command, in lines, to be the Node that runs it. */
const NEAR_LINES = 3;

/** The path a file:// address names; the path itself otherwise. */
function asPath(path: string): string {
  if (!path.startsWith("file://")) return path;
  try {
    return decodeURIComponent(new URL(path).pathname);
  } catch {
    return path;
  }
}

export interface RepairOptions {
  /** The settings files to look in; those `agentSettingsFiles` lists unless given. */
  files?: readonly string[];
  /** The Node and the command line (`…/dist/cli/main.js`) that run Varys now. */
  node: string;
  main: string;
  log: (line: string) => void;
  exists?: (path: string) => boolean;
  /** The path a Homebrew program keeps across updates; `lastingPath` unless given. */
  lasting?: (path: string) => string;
}

/**
 * Mends each settings file that runs Varys with a Node or a copy of Varys that is gone: those
 * paths are changed to the ones that run Varys now, and nothing else in the file is touched. A
 * Node counts as Varys's when it is in the same command as Varys, or within a few lines of it
 * (a TOML server's `command` beside its `args`). Resolves with the files it changed. Never throws.
 */
export async function repairAgentSettings(options: RepairOptions): Promise<string[]> {
  const exists = options.exists ?? existsSync;
  const copy = VARYS_FILE.exec(options.main)?.[1];
  if (copy === undefined) return [];
  const changed: string[] = [];
  for (const file of options.files ?? agentSettingsFiles()) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    if (!/[\\/]dist[\\/]/.test(text)) continue;
    const strings = quotedStrings(text);
    const lines = text.split("\n");
    const lineOf = (at: number) => text.slice(0, at).split("\n").length;
    /** Whether the lines around this one are Varys's: its server's name, its hooks' words. */
    const varysAround = (line: number) =>
      /varys|--source/i.test(
        lines.slice(Math.max(0, line - 1 - NEAR_LINES), line + NEAR_LINES).join("\n"),
      );
    // Another program's dist/cli/main.js is not Varys's, so only one among Varys's words counts.
    const varysLines = new Set(
      strings
        .filter((each) => pathsIn(each.value).some((path) => VARYS_FILE.test(asPath(path))))
        .map((each) => lineOf(each.at))
        .filter(varysAround),
    );
    if (varysLines.size === 0) continue;
    /** Each path to change, what to, and why, for the log. */
    const replacements = new Map<string, { now: string; why: string }>();
    for (const each of strings) {
      const line = lineOf(each.at);
      const near = [...varysLines].some((varys) => Math.abs(varys - line) <= NEAR_LINES);
      for (const found of pathsIn(each.value)) {
        const path = asPath(found);
        const varys = VARYS_FILE.exec(path);
        const node = varys === null && NODE.test(basename(path));
        if (varys === null ? !(node && near) : !varysLines.has(line)) continue;
        const what = node ? "a Node" : "a copy of Varys";
        if (exists(path)) {
          // One in a Homebrew version's folder moves to the folder that stays across updates.
          const lasting = (options.lasting ?? lastingPath)(path);
          if (lasting !== path) {
            replacements.set(path, { now: lasting, why: `${what} in a folder updates take away` });
          }
          continue;
        }
        // The Node, or the same file of the copy, that runs Varys now.
        const now = varys === null ? options.node : `${copy}${varys[2] ?? ""}`;
        if (now !== path && exists(now)) {
          replacements.set(path, { now, why: `${what} that's gone (${path})` });
        }
      }
    }
    if (replacements.size === 0) continue;
    let next = text;
    for (const [old, { now }] of replacements) {
      // As JSON and TOML write it, with its backslashes doubled; as it is; and as an address.
      const forms: [string, string][] = [
        [JSON.stringify(old).slice(1, -1), JSON.stringify(now).slice(1, -1)],
        [old, now],
        [pathToFileURL(old).href, pathToFileURL(now).href],
      ];
      for (const [from, to] of forms) next = next.split(from).join(to);
    }
    if (next === text) continue;
    try {
      const { mode } = await stat(file);
      await writeFile(file, next, { mode });
      changed.push(file);
      const why = [...new Set([...replacements.values()].map((each) => each.why))];
      options.log(`${file} ran Varys with ${why.join(" and ")}; it runs the one Varys runs on now`);
    } catch (error) {
      options.log(`couldn't mend ${file}: ${errorMessage(error)}`);
    }
  }
  return changed;
}

/**
 * Mends the Node setup kept for the plugin's `varys` command, when that Node is gone. Resolves
 * whether it changed it. Never throws.
 */
export async function repairRecordedNode(
  file: string,
  node: string,
  exists: (path: string) => boolean = existsSync,
): Promise<boolean> {
  try {
    const recorded = (await readFile(file, "utf8")).trim();
    if (recorded === "" || recorded === node || exists(recorded)) return false;
    await writeFile(file, `${node}\n`);
    return true;
  } catch {
    return false;
  }
}
