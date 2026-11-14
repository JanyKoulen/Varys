import { type Command, fail } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "reset",
      summary: "Start fresh: end open conversations and forget the agent's context",
    },
  ],
  run: async (_args, { output, client }) => {
    try {
      await client.reset();
      output.out("Started fresh: the next request begins a new conversation.");
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
