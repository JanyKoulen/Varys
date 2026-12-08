import { homedir } from "node:os";
import nodePath, { join, resolve } from "node:path";

export interface VarysPaths {
  /** Varys's own settings, keys, models and logs, out of sight. */
  home: string;
  config: string;
  /** Routines, in the general folder. */
  routines: string;
  /**
   * The general folder, "Varys General": what the user reads and changes (routines, the profile,
   * how Varys behaves) and where general requests run, so their sessions show up in Claude
   * Code's history like any project's. It holds only what agents may see.
   */
  agent: string;
  memory: string;
  frames: string;
  /** Photos the user asked Varys to take, kept where they look for pictures. */
  photos: string;
  certs: string;
  models: string;
  state: string;
  logs: string;
  /** One folder per place, holding what belongs to it, e.g. its tasks folder. */
  places: string;
}

/** The folder an environment variable names, made absolute; undefined when it is unset or empty. */
function folderFrom(
  env: NodeJS.ProcessEnv,
  name: "VARYS_HOME" | "VARYS_GENERAL",
): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : resolve(value);
}

/** All runtime data lives under `~/.varys/`, or `VARYS_HOME` when set. Never inside the repo. */
export function varysHome(env: NodeJS.ProcessEnv = process.env): string {
  return folderFrom(env, "VARYS_HOME") ?? join(homedir(), ".varys");
}

/** The general folder: `~/Varys General`, or `VARYS_GENERAL`, or inside `VARYS_HOME` when set. */
export function generalFolder(env: NodeJS.ProcessEnv = process.env): string {
  return (
    folderFrom(env, "VARYS_GENERAL") ??
    join(folderFrom(env, "VARYS_HOME") ?? homedir(), "Varys General")
  );
}

/** Photos Varys takes when asked: `~/Pictures/Varys`, or inside `VARYS_HOME` when set. */
export function photosFolder(env: NodeJS.ProcessEnv = process.env): string {
  const home = folderFrom(env, "VARYS_HOME");
  return home === undefined ? join(homedir(), "Pictures", "Varys") : join(home, "photos");
}

/**
 * In Varys's home while a step the user allowed out loud waits for Claude's retry. Claude Code's
 * PreToolUse hook runs before every tool call of every session, so it answers by itself, without
 * starting Node, while this file is missing. Only a hint: the yes itself lives in Varys's memory.
 */
export const retryFileName = "retry-allowed";

export function varysPaths(env: NodeJS.ProcessEnv = process.env): VarysPaths {
  const home = varysHome(env);
  const agent = generalFolder(env);
  return {
    home,
    config: join(home, "config.json"),
    routines: join(agent, "routines"),
    agent,
    memory: join(agent, "memory"),
    // Hidden: pictures taken for agents, removed again after each run.
    frames: join(agent, ".frames"),
    photos: photosFolder(env),
    certs: join(home, "certs"),
    models: join(home, "models"),
    state: join(home, "state.json"),
    logs: join(home, "logs"),
    places: join(home, "places"),
  };
}

/** Where tasks started in a place work when they belong to no project, e.g. an email. */
export function placeTasksFolder(paths: Pick<VarysPaths, "places">, place: string): string {
  return join(paths.places, place, "tasks");
}

/**
 * Whether `path` is `folder` or inside it. A path on another drive (Windows) is outside, though
 * `relative` gives it back whole rather than starting with "..".
 */
export function isWithin(
  folder: string,
  path: string,
  {
    relative,
    isAbsolute,
    sep,
  }: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const inside = relative(folder, path);
  return (
    inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  );
}
