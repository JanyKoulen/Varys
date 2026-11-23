import { type Command, fail } from "../command.js";

const said = {
  stopped: "Varys stopped.",
  "not running": "Varys isn't running.",
  stopping: "Varys is still stopping. If it doesn't, press Ctrl+C where it runs.",
} as const;

/** Stops the running Varys from any terminal, wherever it was started. */
export const command: Command = {
  help: [
    {
      name: "stop",
      summary: "Stop the running Varys, from any terminal",
      details: "It does what Ctrl+C does where Varys runs.",
    },
  ],
  run: async (_args, { output, client }) => {
    const { stopRunningVarys } = await import("../stop-varys.js");
    try {
      const outcome = await stopRunningVarys(client);
      output.out(said[outcome]);
      return outcome === "stopping" ? 1 : 0;
    } catch (error) {
      return fail(output, error);
    }
  },
};
