import { parseArgs } from "node:util";
import { type Command, fail } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "say",
      args: "<text>",
      summary: "Say something through Varys's speaker",
      options: [["--device <id>", "Say it through this speaker, or a place's"]],
      examples: ['varys say "The build is green."'],
    },
  ],
  run: async (args, { output, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { device: { type: "string" } },
    });
    const text = positionals.join(" ").trim();
    if (text === "") {
      output.err("Usage: varys say [--device <id>] <text>");
      return 2;
    }
    try {
      await client.say({ text, ...(values.device ? { deviceId: values.device } : {}) });
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
