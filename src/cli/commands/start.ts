import type { Output } from "../../core/output.js";
import type { Command } from "../command.js";
import { paintLogLine } from "../view/log-lines.js";
import { colorLevel, painter } from "../view/text.js";

/** The part of the terminal's stream `coloured` reads. */
interface Screen {
  isTTY?: boolean;
  getColorDepth?: () => number;
}

/** In a terminal that shows colour, each line `varys start` prints is coloured by what it says. */
export function coloured(
  output: Output,
  env: NodeJS.ProcessEnv,
  stdout: Screen = process.stdout,
): Output {
  if (stdout.isTTY !== true) return output;
  const level = colorLevel(stdout.getColorDepth?.() ?? 1, env);
  if (level === "none") return output;
  const paint = painter(level);
  return { ...output, out: (line) => output.out(paintLogLine(line, paint)) };
}

export const command: Command = {
  help: [
    {
      name: "start",
      args: "[--port <port>] [--verbose]",
      summary: 'Run Varys: the console, phones, cameras, "Hey Varys" and routines',
      details: "Press Ctrl+C, or run `varys stop` in another terminal, to stop it.",
      options: [
        ["--port <port>", "The port the console and phones connect to (8443)"],
        ["--verbose", "Also print the trace in the terminal"],
      ],
    },
  ],
  run: async (args, { output, paths, env }) => {
    const { parseStartArgs, start } = await import("../../app/start.js");
    return start(parseStartArgs(args), { paths, output: coloured(output, env), env });
  },
};
