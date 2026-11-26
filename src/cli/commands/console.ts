import { parseArgs } from "node:util";
import type { ControlClient } from "../../control/control-client.js";
import { errorMessage } from "../../core/unknown.js";
import type { Command } from "../command.js";

/** The running Varys's console link, its key in it; undefined when Varys isn't running. */
export async function consoleLink(
  client: Pick<ControlClient, "watch">,
  waitMs = 2_000,
): Promise<string | undefined> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), waitMs);
  let url: string | undefined;
  try {
    await client.watch((state) => {
      url = state.consoleUrl;
      stop.abort();
    }, stop.signal);
  } catch {
    // Not running, or it didn't answer in time.
  } finally {
    clearTimeout(timer);
  }
  return url;
}

/**
 * Opens the console in the browser, the link carrying its key, so nothing has to be copied out
 * of the terminal: the page that turns this computer's camera and microphone on in a tab.
 */
export const command: Command = {
  help: [
    {
      name: "console",
      args: "[--print]",
      summary: "Open the console in the browser, to turn the camera and microphone on there",
      details:
        "The link carries the console's key, so the page connects at once. Varys must be running.",
      options: [["--print", "Print the link instead of opening it"]],
      examples: ["varys console", "varys console --print"],
    },
  ],
  run: async (args, context) => {
    const { output, client, interactive, openLink } = context;
    const { values } = parseArgs({ args, options: { print: { type: "boolean" } } });
    const url = await consoleLink(client);
    if (url === undefined) {
      output.err("Varys isn't running. Start it with `varys start`, then run this again.");
      return 1;
    }
    if (values.print === true || interactive !== true) {
      output.out(url);
      return 0;
    }
    try {
      await (openLink ?? (await import("../open-url.js")).openUrl)(url);
    } catch (error) {
      output.err(`Couldn't open the browser (${errorMessage(error)}). Open this link:`);
      output.out(url);
      return 1;
    }
    output.out("Opened the console in your browser. Click Start camera and microphone there.");
    output.out(`If it didn't open: ${url}`);
    return 0;
  },
};
