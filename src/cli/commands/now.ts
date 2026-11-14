import { parseArgs } from "node:util";
import { type Command, fail } from "../command.js";

/** Prints what Varys senses right now, as the `now` tool returns it. */
export const command: Command = {
  help: [
    {
      name: "now",
      args: "[--place <place>]",
      summary:
        "What Varys senses right now: who is in view, what the microphone hears, the last minute and whether a conversation is open",
      examples: ["varys now"],
    },
  ],
  run: async (args, { output, client }) => {
    const { values } = parseArgs({ args, options: { place: { type: "string" } } });
    try {
      output.out(await client.now(values.place === undefined ? {} : { place: values.place }));
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
