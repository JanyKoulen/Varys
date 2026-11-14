import type { Command } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "start",
      summary:
        'Run Varys: console, phones, cameras, "Hey Varys" and routines (--port 8443, --verbose to also show the trace in the terminal)',
    },
  ],
  run: async (args, { output, paths, env }) => {
    const { parseStartArgs, start } = await import("../../app/start.js");
    return start(parseStartArgs(args), { paths, output, env });
  },
};
