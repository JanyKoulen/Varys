import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runCommand, shellQuote } from "../agents/process.js";
import { defined } from "../core/defined.js";
import { isRecord } from "../core/unknown.js";
import { packageRoot } from "./plugin.js";

/** Which Varys this copy is, when it is a git checkout. */
export interface CheckoutVersion {
  /** Short commit hash, e.g. "c4bb5ad". */
  commit: string;
  /** When that commit was made, in local time, e.g. "2026-11-16 21:40". */
  date: string;
  /** How many changes the newest Varys (origin/main) has that this copy lacks; undefined when unknown. */
  behind?: number;
  /** Whether origin/main was fetched just now, so `behind: 0` means this is the newest. */
  fetched: boolean;
  /** Whether the checkout is on no branch, as an update with `checkout --detach` leaves it. */
  detached: boolean;
  /** The checkout's folder. */
  root: string;
  /**
   * The commit the running build was made from, when it isn't the checkout's: the code was
   * updated without `npm run build`, so Varys still runs the older code.
   */
  builtFrom?: string;
}

export interface VersionOptions {
  env: NodeJS.ProcessEnv;
  /** Asks GitHub for the newest Varys first; without it, compares with what was fetched last. */
  fetch: boolean;
  /** How long the fetch may take before Varys gives up on it. */
  fetchTimeoutMs?: number;
  /**
   * The stamp `npm run build` leaves beside the running code, dist/build.json, with the commit it
   * was built from; none when Varys runs from its sources.
   */
  buildStamp?: string;
}

/** Beside this file once built: dist/build.json. */
const ownStamp = fileURLToPath(new URL("../build.json", import.meta.url));

/** The commit a build was stamped with, or undefined without a readable stamp. */
async function stampedCommit(file: string): Promise<string | undefined> {
  try {
    const stamp: unknown = JSON.parse(await readFile(file, "utf8"));
    const commit = isRecord(stamp) ? stamp.commit : undefined;
    return typeof commit === "string" && /^[0-9a-f]{7,64}$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which commit this copy of Varys runs and how far behind the newest it is, so a test on old
 * code shows at a glance. Resolves undefined when the copy isn't a git checkout of its own
 * (installed from npm, or inside someone else's repository); a fetch that fails (offline, no
 * access) only leaves out whether it is the newest. Never rejects.
 */
export async function checkoutVersion(
  options: VersionOptions,
  root = packageRoot(),
): Promise<CheckoutVersion | undefined> {
  const env = { ...options.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: string[], timeoutMs = 3000) => {
    const result = await runCommand("git", ["-C", root, ...args], {
      cwd: root,
      env,
      timeoutMs,
      killGraceMs: 500,
    });
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  };
  try {
    const top = await git(["rev-parse", "--show-toplevel"]);
    if (top === undefined || (await realpath(top)) !== (await realpath(root))) return undefined;
    const head = await git([
      "log",
      "-1",
      "--format=%h%x09%cd%x09%H",
      "--date=format-local:%Y-%m-%d %H:%M",
    ]);
    const [commit, date, full] = head?.split("\t") ?? [];
    if (commit === undefined || date === undefined) return undefined;
    const built = await stampedCommit(options.buildStamp ?? ownStamp);
    const builtFrom =
      built === undefined || full === undefined || built === full
        ? undefined
        : built.slice(0, commit.length);
    const fetched =
      options.fetch &&
      (await git(["fetch", "--quiet", "origin", "main"], options.fetchTimeoutMs ?? 5000)) !==
        undefined;
    const count = await git(["rev-list", "--count", "HEAD..origin/main"]);
    const behind = count === undefined ? Number.NaN : Number(count);
    const branch = await git(["symbolic-ref", "--quiet", "HEAD"]);
    return {
      commit,
      date,
      ...(Number.isInteger(behind) ? { behind } : {}),
      fetched,
      detached: branch === undefined,
      root,
      ...defined({ builtFrom }),
    };
  } catch {
    return undefined;
  }
}

/** The version in a few words, e.g. "c4bb5ad from 2026-11-16 21:40, the newest". */
export function versionWords(version: CheckoutVersion): string {
  const made = `${version.commit} from ${version.date}${version.builtFrom === undefined ? "" : `, built from ${version.builtFrom}`}`;
  if (version.behind === undefined || (version.behind === 0 && !version.fetched)) return made;
  if (version.behind === 0) return `${made}, the newest`;
  return `${made}, ${changes(version.behind)} behind the newest`;
}

/** What to say, loudly, when the copy is behind; undefined when it isn't (or nobody knows). */
export function behindWarning(version: CheckoutVersion | undefined): string | undefined {
  if (version?.behind === undefined || version.behind === 0) return undefined;
  return `YOU ARE ${changes(version.behind).toUpperCase()} BEHIND the newest Varys. Update, then start again: ${checkoutUpdate(version)}`;
}

/** The commands that bring a checkout up to the newest Varys and build it. */
export function checkoutUpdate(version: Pick<CheckoutVersion, "root" | "detached">): string {
  const get = version.detached
    ? "git fetch origin && git checkout -f --detach origin/main"
    : "git pull --ff-only";
  return `cd ${shellQuote(version.root)} && ${get} && npm ci && npm run build`;
}

/**
 * What to say, loudly, when the running build is older than its checkout, as after a `git pull`
 * without `npm run build`; undefined when it isn't. An update that is behind says it first,
 * since it builds too.
 */
export function staleBuildWarning(version: CheckoutVersion | undefined): string | undefined {
  if (version?.builtFrom === undefined || behindWarning(version) !== undefined) return undefined;
  return `THIS COPY STILL RUNS ${version.builtFrom}, AN OLDER BUILD than its code at ${version.commit}. Build it, then start again: cd ${shellQuote(version.root)} && npm run build`;
}

function changes(count: number): string {
  return count === 1 ? "1 change" : `${count} changes`;
}
