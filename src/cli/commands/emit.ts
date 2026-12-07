import { parseArgs } from "node:util";
import { defined } from "../../core/defined.js";
import { customEventNameProblem } from "../../core/events.js";
import { type Command, fail } from "../command.js";

/** Varys's own runs can't emit: a routine could otherwise set itself off again and again. */
const ownRunEmit = "Runs Varys started can't emit events, so a routine can't set itself off.";

export const command: Command = {
  help: [
    {
      name: "emit",
      args: "<event> [data]",
      summary: "Send an event to the routines that run on it",
      details: "A routine runs on an event with `on: <event>` at its top.",
      options: [
        ["--device <id>", "The device it comes from, which sets its place"],
        ["--source <name>", "Who sent it"],
      ],
      examples: ['varys emit build_failed "3 tests fail"'],
    },
  ],
  run: async (args, { output, client, env }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { device: { type: "string" }, source: { type: "string" } },
    });
    const [name = "", ...rest] = positionals;
    const data = rest.join(" ").trim();
    if (name === "") {
      output.err("Usage: varys emit [--device <id>] [--source <name>] <event> [data]");
      return 2;
    }
    const problem = customEventNameProblem(name);
    if (problem !== undefined) {
      output.err(problem);
      return 2;
    }
    if (env.VARYS_RUN !== undefined) {
      output.err(ownRunEmit);
      return 1;
    }
    try {
      await client.emit({
        name,
        ...defined({
          data: data || undefined,
          source: values.source || undefined,
          deviceId: values.device || undefined,
        }),
      });
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
