import { parseArgs } from "node:util";
import { defined } from "../../core/defined.js";
import type { Command } from "../command.js";

/** The live view in the terminal; it can start Varys itself, with `start`'s options. */
export const command: Command = {
  help: [
    {
      name: "view",
      args: "[--port <port>] [--verbose]",
      summary: "Open the live view, as `varys` alone does in a terminal",
      details:
        "It shows your agents and sessions, routines, devices by place, what the camera sees, and step by step what Varys sends to agents and what comes back. It starts Varys if it isn't running, with the options `varys start` takes. Press ? in it for its keys.",
    },
  ],
  run: async (args, { output, client, env, paths }) => {
    const { values } = parseArgs({
      args,
      options: { port: { type: "string" }, verbose: { type: "boolean", default: false } },
    });
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      output.err("The live view needs a terminal. `varys agents` lists sessions as text.");
      return 1;
    }
    // On a computer that isn't set up yet, `varys` alone starts with the setup wizard, which
    // ends in this same live view.
    const { isFirstRun } = await import("../wizard/first-run.js");
    if (await isFirstRun(paths, client)) {
      const { runWizardInTerminal } = await import("../wizard/terminal.js");
      return runWizardInTerminal({ paths, env, output });
    }
    const { spawn } = await import("node:child_process");
    const { runView } = await import("../view/terminal.js");
    const { parseAppConfig, readConfigFile } = await import("../../setup/config.js");
    // A broken config.json is start's to report; the view still opens.
    const agent = await readConfigFile(paths.config)
      .then((raw) => parseAppConfig(raw).agent.default)
      .catch(() => undefined);
    const script = process.argv[1] ?? "";
    const startArgs = [
      "start",
      ...(values.port === undefined ? [] : ["--port", values.port]),
      ...(values.verbose ? ["--verbose"] : []),
    ];
    return runView({
      client,
      stdin: process.stdin,
      stdout: process.stdout,
      env,
      paths,
      ...defined({ agent }),
      startVarys: () =>
        spawn(process.execPath, [script, ...startArgs], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        }),
    });
  },
};
