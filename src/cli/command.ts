import type { answeredOnScreen } from "../chats/approve.js";
import type { Harness } from "../chats/harness.js";
import type { ControlClient } from "../control/control-client.js";
import type { Output } from "../core/output.js";
import type { VarysPaths } from "../core/paths.js";
import { errorCode, errorMessage } from "../core/unknown.js";
import { explainNetworkError } from "../setup/network-error.js";
import type { CheckoutVersion } from "../setup/version.js";
import { readBugsUrl } from "./version.js";

/**
 * One `varys <name>` command: what its help says and what it does. Each lives in its own file
 * in ./commands, and only the one being run is loaded.
 */
export interface Command {
  /** What `varys --help` lists and `varys <name> --help` prints; usually one entry. */
  help: readonly CommandHelp[];
  /**
   * Runs it with the words after its name. Resolves with the exit code: 0 when it worked, 1 when
   * something went wrong (such as Varys not running), 2 when it was called wrongly.
   */
  run: (args: string[], context: CommandContext) => Promise<number>;
}

export interface CommandHelp {
  /** The command as typed, e.g. `look`. */
  name: string;
  /** What follows the name, e.g. `[--photo]`. */
  args?: string;
  /** What it does, in plain words: what `varys --help` lists. */
  summary: string;
  /** More about it, in sentences, which only `varys <name> --help` prints after the summary. */
  details?: string;
  /** Options `varys <name> --help` lists, beyond what the summary says. */
  options?: readonly (readonly [flag: string, what: string])[];
  /** Ways to run it, shown by `varys <name> --help`. */
  examples?: readonly string[];
}

/** What every command gets: where to write, Varys's folders and a line to the running Varys. */
export interface CommandContext {
  output: Output;
  paths: VarysPaths;
  client: ControlClient;
  env: NodeJS.ProcessEnv;
  /** Resolves with everything on stdin, or an empty string if nothing arrives quickly. */
  readStdin: () => Promise<string>;
  now?: () => Date;
  /** Waits this long, as a timer does; for tests, whose `now` moves on by itself. */
  wait?: (ms: number) => Promise<unknown>;
  /** Resolves when the user answered a permission prompt on screen; for tests. */
  answered?: typeof answeredOnScreen;
  /** Whether the app in front holds this process (a hook's agent), if Varys can tell; for tests. */
  inFront?: (pid: number) => Promise<boolean | undefined>;
  /** Finds the Claude Code or Codex process a hook runs under. */
  findHarness?: () => Promise<Harness | undefined>;
  /** True when a person is at the terminal, so `varys` alone opens the live view. */
  interactive?: boolean;
  /** Opens a link in the browser; for tests. */
  openLink?: (url: string) => Promise<void>;
  /**
   * Opens a Claude Code chat in the Claude desktop app, or undefined where that app isn't
   * installed; for tests.
   */
  openInDesktop?: ((sessionId: string, folder: string) => Promise<void>) | undefined;
  /** Which commit this copy runs, compared with the newest fetched; asks git unless given, for tests. */
  version?: () => Promise<CheckoutVersion | undefined>;
}

/** Prints what went wrong and resolves with the exit code for it. */
export function fail(output: Output, error: unknown): number {
  for (const line of failureLines(error)) output.err(line);
  return 1;
}

/**
 * What a command prints for an error: its message; for a network failure, which Node's fetch
 * calls only "fetch failed", the reason in words; for a full disk, which Node calls only
 * "ENOSPC: no space left on device, write", what to do; for a bug, where it happened and where
 * to report it.
 */
export function failureLines(error: unknown): string[] {
  if (isBug(error)) return bugReport(error);
  if (errorCode(error) === "ENOSPC") {
    return ["The disk is full, so Varys can't save its files. Free some space, then try again."];
  }
  return [
    errorMessage(error) === "fetch failed" ? explainNetworkError(error) : errorMessage(error),
  ];
}

/**
 * A mistake in Varys's own code, such as reading a property of undefined, rather than something
 * the user can fix. Those come from JavaScript itself, without the `code` Node gives its own
 * errors (such as ERR_INVALID_URL for an address the user typed); and Node's fetch fails with
 * a TypeError for a network problem.
 */
function isBug(error: unknown): error is Error {
  const engine =
    error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError;
  return engine && errorCode(error) === undefined && error.message !== "fetch failed";
}

/**
 * That it is a bug, where in the code it happened and where to report it, as the Rust compiler
 * answers its own crash with "this is a bug" and where to file it, and clig.dev asks for a
 * traceback and how to submit a bug for errors nobody expected. The request to report it comes
 * last, where the eye lands.
 */
function bugReport(error: Error): string[] {
  const where = (error.stack ?? "")
    .split("\n")
    .filter((line) => line.trimStart().startsWith("at "));
  const url = readBugsUrl();
  return [
    `A bug in Varys stopped this: ${error.message}`,
    ...where,
    `This isn't something you did. Please report it${url === undefined ? "" : ` at ${url}`}, with the lines above and what \`varys --version\` prints.`,
  ];
}
