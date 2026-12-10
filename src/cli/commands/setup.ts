import { UsageError } from "../../core/output.js";
import type { Command } from "../command.js";
import { isSetupPart, partNames } from "../wizard/parts.js";
import { runningChecks } from "./doctor.js";

export const command: Command = {
  help: [
    {
      name: "setup",
      args: "[<part>] [options]",
      summary: "Set Varys up, step by step: your agents, how Varys hears and speaks, and any keys",
      details:
        "Run it again any time: it keeps your settings. With options, or without a terminal, it asks nothing: it makes ~/.varys, downloads the local models, connects your agents and checks it all.",
      options: [
        ["<part>", `Change one part only: ${partNames()}`],
        ["--local", "Voices that run on this computer, with no API key"],
        [
          "--agent <id>",
          'The agent Varys runs: claude-code, codex, or "none" to run none of its own',
        ],
        ["--skip-models", "Don't download the local models now"],
      ],
      examples: ["varys setup", "varys setup voice", "varys setup --local"],
    },
  ],
  run: async (args, { output, paths, env, client, interactive }) => {
    // A person at a terminal gets the wizard, or one part of it; agents, scripts and flags get
    // the plain setup.
    const [first, ...more] = args;
    if (first !== undefined && !first.startsWith("-")) {
      if (!isSetupPart(first) || more.length > 0) {
        throw new UsageError(`The parts \`varys setup\` changes on their own: ${partNames()}.`);
      }
      if (interactive !== true) {
        throw new UsageError(`\`varys setup ${first}\` asks questions, so it needs a terminal.`);
      }
      const { runWizardInTerminal } = await import("../wizard/terminal.js");
      return runWizardInTerminal({ paths, env, output, part: first });
    }
    if (interactive === true && args.length === 0) {
      const { runWizardInTerminal } = await import("../wizard/terminal.js");
      return runWizardInTerminal({ paths, env, output });
    }
    // Loaded only here: it pulls in the native model runtimes, which `varys --help` must not wait for.
    const { parseSetupArgs, setup } = await import("../../setup/setup.js");
    return setup(parseSetupArgs(args), {
      paths,
      output,
      env,
      verify: async (found) => {
        const { doctor } = await import("../../setup/doctor.js");
        return doctor({ paths, output, env, ...runningChecks(client), ...found });
      },
    });
  },
};
