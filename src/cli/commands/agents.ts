import { parseArgs } from "node:util";
import { type Command, fail } from "../command.js";

export const stateWords = {
  working: "working",
  waiting: "done, waiting for you",
  approval: "needs your approval",
  idle: "idle",
  ended: "ended",
} as const;

/**
 * The open agent sessions and what each is doing; `--hours <n>` lists every session active in
 * the last n hours, ended ones too. `rename <agent> <name>` renames one.
 */
export const command: Command = {
  help: [
    {
      name: "agents",
      args: "[rename <agent> <name>]",
      summary: "List open agent sessions and what each is doing, or rename one",
      options: [["--hours <n>", "Every session active in the last n hours, ended ones too"]],
      examples: ["varys agents", "varys agents rename my-app Zapper"],
    },
  ],
  run: async (args, { output, client }) => {
    try {
      if (args[0] === "rename") {
        const [, who, ...rest] = args;
        const name = rest.join(" ").trim();
        if (who === undefined || name === "") {
          output.err("Usage: varys agents rename <agent> <new name>, e.g. rename my-app Zapper");
          return 2;
        }
        const old = await client.rename(who, name);
        if (old === undefined) {
          output.err(`No agent session matches "${who}".`);
          return 1;
        }
        output.out(`Renamed ${old} to ${name}.`);
        return 0;
      }
      const { values } = parseArgs({ args, options: { hours: { type: "string" } } });
      const hours = values.hours === undefined ? undefined : Number(values.hours);
      if (hours !== undefined && !(hours > 0)) {
        output.err("Usage: varys agents [--hours <n>], e.g. --hours 5");
        return 2;
      }
      const list = await client.agents(
        hours === undefined ? {} : { withinMs: Math.round(hours * 3_600_000) },
      );
      if (list.length === 0) {
        output.out(
          hours === undefined
            ? "No agent sessions are open."
            : `No agent sessions in the last ${hours} hours.`,
        );
      }
      for (const agent of list) {
        const state = agent.state === undefined ? "" : `: ${stateWords[agent.state]}`;
        const note = agent.note === undefined ? "" : `, ${agent.note}`;
        const deaf = agent.socket === undefined ? " (can't take messages)" : "";
        output.out(`${agent.name}${state}${note}${deaf}`);
      }
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
