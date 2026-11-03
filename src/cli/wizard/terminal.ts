import type { VarysPaths } from "../../core/paths.js";
import type { Output } from "../commands.js";
import { colorLevel } from "../view/text.js";
import { createPrompter, WizardCancelled } from "./prompts.js";
import { runSetupWizard } from "./setup-wizard.js";

/** Runs the setup wizard on this process's terminal. */
export async function runWizardInTerminal(context: {
  paths: VarysPaths;
  env: NodeJS.ProcessEnv;
  output: Output;
}): Promise<number> {
  const level = colorLevel(process.stdout.getColorDepth?.() ?? 1, context.env);
  const prompter = createPrompter(process.stdin, process.stdout, level);
  try {
    return await runSetupWizard({ paths: context.paths, env: context.env, prompter });
  } catch (error) {
    if (error instanceof WizardCancelled) {
      context.output.out("");
      context.output.out("Setup stopped. Run `varys setup` to pick up where you left off.");
      return 130;
    }
    throw error;
  } finally {
    prompter.close();
  }
}
