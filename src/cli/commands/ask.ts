import { parseArgs } from "node:util";
import { parseDuration } from "../../routines/duration.js";
import { type Command, fail } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "ask",
      args: "<question>",
      summary: "Ask out loud and print the spoken answer",
      options: [
        ["--device <id>", "Ask through this speaker and microphone, or a place's"],
        ["--from <name>", 'Who is asking, said first: "<name> asks: …"'],
        ["--timeout 60s", "How long to wait for an answer"],
      ],
      examples: ['varys ask "Should I push to main?"'],
    },
  ],
  run: async (args, { output, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        device: { type: "string" },
        from: { type: "string" },
        timeout: { type: "string" },
      },
    });
    const question = positionals.join(" ").trim();
    const timeoutMs = values.timeout === undefined ? 60_000 : parseDuration(values.timeout);
    if (question === "" || timeoutMs === undefined) {
      output.err("Usage: varys ask [--device <id>] [--from <name>] [--timeout 60s] <question>");
      return 2;
    }
    try {
      const answer = await client.ask({
        question,
        timeoutMs,
        ...(values.device ? { deviceId: values.device } : {}),
        ...(values.from ? { from: values.from } : {}),
      });
      output.out(answer);
      return 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
