import { UsageError } from "../../core/output.js";
import type { Command } from "../command.js";
import { isSetupPart, partNames } from "../wizard/parts.js";
import { runningChecks } from "./doctor.js";

export const command: Command = {
  help: [
    {
      name: "setup",
      summary:
        "Guided setup in a terminal: connect your agents, pick how Varys hears and speaks, add any keys; `varys setup agents`, `voice`, `name`, `permissions`, `routines` or `sound` changes one part; with options or without a terminal, create ~/.varys, download local models, connect your agents and check it all (--local for on-device voices, --agent codex, --agent none for no agent of Varys's own, --skip-models)",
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
      verify: async () => {
        const { doctor } = await import("../../setup/doctor.js");
        return doctor({ paths, output, env, ...runningChecks(client) });
      },
    });
  },
};
