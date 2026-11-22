import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { ControlClient } from "../../control/control-client.js";
import { lanAddresses } from "../../server/network.js";
import {
  phoneSteps,
  readAuthority,
  type TrustTools,
  trustHere,
  trustState,
  untrustHere,
} from "../../setup/trust.js";
import { type Command, type CommandContext, fail } from "../command.js";

async function askYesNo(question: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await terminal.question(`${question} (y/N) `)).trim());
  } finally {
    terminal.close();
  }
}

/** The port the running Varys serves on, from its console's address; the usual one otherwise. */
async function servedPort(client: Pick<ControlClient, "watch">): Promise<number> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 2_000);
  let port: number | undefined;
  try {
    await client.watch((state) => {
      if (state.consoleUrl !== undefined)
        port = Number(new URL(state.consoleUrl).port) || undefined;
      stop.abort();
    }, stop.signal);
  } catch {
    // Not running: the usual port.
  } finally {
    clearTimeout(timer);
  }
  return port ?? (await import("../../server/start.js")).DEFAULT_PORT;
}

export interface TrustOptions {
  remove: boolean;
  yes: boolean;
  tools?: TrustTools;
  /** Asks the person at the terminal; resolves with whether they said yes. */
  confirm?: (question: string) => Promise<boolean>;
  /** The computer's network addresses, the first where phones reach it. */
  addresses?: () => string[];
}

/**
 * Trusts Varys's certificate on this computer, asking first, and says how a phone trusts it, so
 * Varys's pages open with no "not secure" warning. Resolves with the exit code.
 */
export async function trust(context: CommandContext, options: TrustOptions): Promise<number> {
  const { output, paths, client } = context;
  const platform = options.tools?.platform ?? process.platform;
  const mac = platform === "darwin";
  const authority = await readAuthority(paths.home);
  if (authority === undefined) {
    output.err("Varys makes its certificate when it first starts. Run `varys start`, then this.");
    return 1;
  }

  if (options.remove) {
    const outcome = await untrustHere(paths.home, options.tools);
    (outcome.ok ? output.out : output.err)(outcome.message);
    return outcome.ok ? 0 : 1;
  }

  let code = 0;
  const state = await trustState(paths.home, options.tools);
  if (state === "trusted") {
    output.out(`✓ ${mac ? "This Mac" : "This computer"} trusts Varys's certificate.`);
  } else {
    const question = mac
      ? "Trust Varys's certificate on this Mac, so its pages open without a warning? The Mac asks for your password."
      : "Trust Varys's certificate on this computer, so its pages open without a warning?";
    const ask = options.confirm ?? (context.interactive === true ? askYesNo : undefined);
    const yes = options.yes || (ask !== undefined && (await ask(question)));
    if (yes) {
      const outcome = await trustHere(paths.home, options.tools);
      (outcome.ok ? output.out : output.err)(outcome.message);
      if (!outcome.ok) code = 1;
    } else {
      output.out(
        `${mac ? "This Mac" : "This computer"} doesn't trust it yet; \`varys trust --yes\` trusts it.`,
      );
    }
  }

  const address = (options.addresses ?? lanAddresses)()[0];
  if (address === undefined) {
    output.out("Phones: Varys found no network address for them to reach it on.");
    return code;
  }
  const url = `https://${address}:${await servedPort(client)}/varys.crt`;
  output.out("");
  output.out("To stop the warning on a phone, trust it there too:");
  for (const line of phoneSteps(url, authority)) output.out(`  ${line}`);
  return code;
}

export const command: Command = {
  help: [
    {
      name: "trust",
      args: "[--yes] [--remove]",
      summary:
        "Trust Varys's certificate on this computer and your phones, so its pages open without a 'not secure' warning",
      options: [
        ["--yes", "don't ask first; the computer may still ask for your password"],
        ["--remove", "stop trusting it on this computer"],
      ],
    },
  ],
  run: async (args, context) => {
    try {
      const { values } = parseArgs({
        args,
        options: {
          yes: { type: "boolean", short: "y", default: false },
          remove: { type: "boolean", default: false },
        },
      });
      return await trust(context, { remove: values.remove, yes: values.yes });
    } catch (error) {
      return fail(context.output, error);
    }
  },
};
