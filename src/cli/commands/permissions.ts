import type { Command } from "../command.js";

/** Walks through what macOS lets Varys's chats do, as setup does, to turn more on later. */
export const command: Command = {
  help: [
    {
      name: "permissions",
      summary:
        "On a Mac, see and turn on what Varys's chats may do in your apps: Accessibility, Automation, Screen Recording, Full Disk Access",
    },
  ],
  run: async (_args, { output, env }) => {
    if (process.platform !== "darwin") {
      output.out("Nothing to turn on here: only a Mac asks before apps may use other apps.");
      return 0;
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      output.err("`varys permissions` needs a terminal, as it asks a question for each switch.");
      return 1;
    }
    const { colorLevel } = await import("../view/text.js");
    const { createPrompter, WizardCancelled } = await import("../wizard/prompts.js");
    const { macPermissionsStep } = await import("../wizard/mac-permissions.js");
    const prompter = createPrompter(
      process.stdin,
      process.stdout,
      colorLevel(process.stdout.getColorDepth?.() ?? 1, env),
    );
    try {
      prompter.heading("What may Varys do on this Mac?");
      await macPermissionsStep(prompter, env);
      return 0;
    } catch (error) {
      if (error instanceof WizardCancelled) return 130;
      throw error;
    } finally {
      prompter.close();
    }
  },
};
