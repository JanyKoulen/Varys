import type { answeredOnScreen } from "../chats/approve.js";
import type { Harness } from "../chats/harness.js";
import type { ControlClient } from "../control/control-client.js";
import type { Output } from "../core/output.js";
import type { VarysPaths } from "../core/paths.js";
import { errorMessage } from "../core/unknown.js";
import type { CheckoutVersion } from "../setup/version.js";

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
  /** What it does, in plain words. */
  summary: string;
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
  /** Resolves when the user answered a permission prompt on screen; for tests. */
  answered?: typeof answeredOnScreen;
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
  output.err(errorMessage(error));
  return 1;
}
