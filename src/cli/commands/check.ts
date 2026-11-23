import { soundKind } from "../../core/sounds.js";
import { loadRoutines } from "../../routines/load.js";
import type { Command } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "check",
      args: "[folder]",
      summary: "Check routine files for problems, and list the events they run on",
      details: "Without a folder, it checks your routines.",
      examples: ["varys check"],
    },
  ],
  run: async (args, { output, paths }) => {
    const folder = args[0] ?? paths.routines;
    const { routines, problems } = await loadRoutines(folder);
    for (const problem of problems) {
      output.err(`${problem.file}:`);
      for (const error of problem.errors) {
        output.err(`  - ${error}`);
      }
    }
    const count = `${routines.length} routine${routines.length === 1 ? "" : "s"}`;
    if (problems.length > 0) {
      output.err(`${count} OK, ${problems.length} with problems.`);
      return 1;
    }
    output.out(`${count} OK.`);
    const events = [
      ...new Set(
        routines.flatMap(({ trigger }) => (trigger.on === "event" ? [trigger.event] : [])),
      ),
    ].sort();
    // A misspelled event name never fires, so show which ones the routines wait for.
    const sounds = events.filter((event) => soundKind(event) !== undefined);
    const others = events.filter((event) => soundKind(event) === undefined);
    if (sounds.length > 0) output.out(`Sounds Varys listens for: ${sounds.join(", ")}`);
    if (others.length > 0) output.out(`Custom events: ${others.join(", ")}`);
    return 0;
  },
};
