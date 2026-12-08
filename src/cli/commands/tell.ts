import { parseArgs } from "node:util";
import { defined } from "../../core/defined.js";
import { type Command, fail } from "../command.js";

/** Passes words to a running session, as saying "tell <session> …" does. */
export const command: Command = {
  help: [
    {
      name: "tell",
      args: "[--to <session>] <words>",
      summary: "Pass words to a running Claude Code session, and hear its answer out loud",
      details: 'It does what saying "tell <session> …" does.',
      options: [["--to <session>", "The session, by its name in `varys agents`"]],
      examples: ['varys tell --to website "the tests can wait"'],
    },
  ],
  run: async (args, { output, client, env }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { to: { type: "string" } },
    });
    const text = positionals.join(" ").trim();
    if (text === "") {
      output.err("Usage: varys tell [--to <session>] <words>");
      return 2;
    }
    try {
      // Typed by the user, or run by one of Varys's own runs, whose words aren't the user's.
      output.out(
        await client.tell({
          text,
          ...(values.to ? { to: values.to } : {}),
          ...defined({ run: env.VARYS_RUN }),
        }),
      );
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
