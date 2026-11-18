import { parseArgs } from "node:util";
import type { Command } from "../command.js";

/** Takes Varys off this computer and out of the user's agents. */
export const command: Command = {
  help: [
    {
      name: "uninstall",
      args: "[--all] [--yes]",
      summary:
        "Take Varys out of your agents and off this computer; your settings stay unless --all",
      options: [
        ["--all", "also delete ~/.varys: settings, keys, downloaded models and logs"],
        ["--yes", "don't ask first"],
      ],
    },
  ],
  run: async (args, context) => {
    const { values } = parseArgs({
      args,
      options: {
        all: { type: "boolean", default: false },
        yes: { type: "boolean", short: "y", default: false },
      },
    });
    const { uninstallVarys } = await import("../uninstall.js");
    return uninstallVarys(context, { all: values.all, yes: values.yes });
  },
};
