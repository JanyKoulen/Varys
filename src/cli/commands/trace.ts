import { parseArgs } from "node:util";
import {
  lastConversation,
  readTrace,
  type SharedTrace,
  shareable,
  traceFilePath,
} from "../../core/trace-file.js";
import type { Command } from "../command.js";
import { readTimings, timingSummary } from "../trace-timing.js";

/** What `varys trace` left out, with how to see it. */
function leftOut(shared: SharedTrace | undefined): string | undefined {
  if (shared === undefined) return undefined;
  const profile = shared.profiles > 0;
  const ignored = shared.ignored > 0;
  if (profile && ignored) {
    return "your profile and the words Varys ignored are left out, --private shows them";
  }
  if (profile) return "your profile is left out, --private shows it";
  if (ignored) return "the words Varys ignored are left out, --private shows them";
  return undefined;
}

/** The line `varys start` writes to the trace each time it starts. */
const startMarker = "==== Varys started";

export const command: Command = {
  help: [
    {
      name: "trace",
      args: "[--all] [--private]",
      summary:
        "Print the last conversation from today's trace: what was heard, what the agent was asked, the tools it used and what it answered",
      details:
        "Your profile and the words Varys ignored are left out, so you can share it, for example in a bug report.",
      options: [
        ["--all", "Print the whole day, not only the last conversation"],
        ["--private", "Keep your profile and the ignored words in"],
      ],
      examples: ["varys trace", "varys trace --all"],
    },
    {
      name: "trace",
      args: "--timing [--since-start]",
      summary:
        "How fast Varys answered over the last week, step by step from when you stopped talking",
      options: [["--since-start", "Only since Varys last started, e.g. after an update"]],
      examples: ["varys trace --timing --since-start"],
    },
  ],
  run: async (args, { output, paths, now }) => {
    const { values } = parseArgs({
      args,
      options: {
        all: { type: "boolean", default: false },
        private: { type: "boolean", default: false },
        timing: { type: "boolean", default: false },
        "since-start": { type: "boolean", default: false },
      },
    });
    const today = (now ?? (() => new Date()))();
    if (values.timing) {
      // Traces are kept for a week: how fast Varys answered over all of it, or since it last
      // started, to see what an update changed.
      const texts: string[] = [];
      for (let back = 6; back >= 0; back--) {
        const date = new Date(today);
        date.setDate(date.getDate() - back);
        const text = await readTrace(paths.logs, date);
        if (text !== undefined) texts.push(text);
      }
      let all = texts.join("\n");
      if (values["since-start"]) all = all.slice(Math.max(0, all.lastIndexOf(startMarker)));
      const timings = readTimings(all);
      const span = values["since-start"] ? "since Varys last started" : "over the last week";
      if (timings.size === 0) {
        output.err(`No timed replies ${span} yet. Talk to Varys, then try again.`);
        return 1;
      }
      output.out(`How long after you stopped talking each step came, ${span}:`);
      for (const line of timingSummary(timings)) output.out(line);
      return 0;
    }
    const text = await readTrace(paths.logs, today);
    const file = traceFilePath(paths.logs, today);
    if (text === undefined || text.trim() === "") {
      output.err(`Nothing traced today yet (${file}). Run \`varys start\` first.`);
      return 1;
    }
    const shown = values.all ? text.trimEnd() : lastConversation(text);
    // Made to be shared, e.g. in a bug report: private details stay out unless asked for.
    const shared = values.private ? undefined : shareable(shown, text);
    output.out(shared?.text ?? shown);
    output.out("");
    const notes = [`from ${file}`];
    const left = leftOut(shared);
    if (left !== undefined) notes.push(left);
    if (!values.all) notes.push("--all prints the whole day");
    output.out(`(${notes.join("; ")})`);
    return 0;
  },
};
