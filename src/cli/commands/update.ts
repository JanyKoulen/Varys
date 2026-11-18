import { parseArgs } from "node:util";
import type { Command } from "../command.js";

/** Updates Varys the way it was installed: install.sh's copy, npm, Homebrew or a git checkout. */
export const command: Command = {
  help: [
    {
      name: "update",
      args: "[--from <package>]",
      summary: "Update Varys to the newest version, the way it was installed",
      options: [
        [
          "--from <package>",
          "install this instead of the newest Varys on npm, e.g. a .tgz from `npm pack`",
        ],
      ],
      examples: ["varys update"],
    },
  ],
  run: async (args, context) => {
    const { values } = parseArgs({ args, options: { from: { type: "string" } } });
    const { updateVarys } = await import("../update.js");
    return updateVarys(context, values.from === undefined ? {} : { from: values.from });
  },
};
