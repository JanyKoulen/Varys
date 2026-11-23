import { parseArgs } from "node:util";
import { maxLookBackMinutes } from "../../control/control-protocol.js";
import { defined } from "../../core/defined.js";
import { type Command, fail } from "../command.js";

/** Prints what Varys senses right now, as the `now` tool returns it. */
export const command: Command = {
  help: [
    {
      name: "now",
      args: "[--place <place>] [--minutes <1-60>]",
      summary:
        "What Varys senses right now: who is in view, what the microphone hears, the last minute and whether a conversation is open",
      options: [
        ["--place <place>", "Ask about this place"],
        ["--minutes <1-60>", "How far back to tell, in minutes (1)"],
      ],
      examples: ["varys now", "varys now --minutes 30"],
    },
  ],
  run: async (args, { output, client }) => {
    const { values } = parseArgs({
      args,
      options: { place: { type: "string" }, minutes: { type: "string" } },
    });
    const minutes = values.minutes === undefined ? undefined : Number(values.minutes);
    if (
      minutes !== undefined &&
      (!Number.isInteger(minutes) || minutes < 1 || minutes > maxLookBackMinutes)
    ) {
      output.err(`--minutes takes a whole number from 1 to ${maxLookBackMinutes}.`);
      return 2;
    }
    try {
      output.out(
        await client.now({
          ...defined({ place: values.place, minutes }),
        }),
      );
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
