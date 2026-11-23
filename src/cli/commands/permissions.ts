import { join } from "node:path";
import { defined } from "../../core/defined.js";
import type { Command } from "../command.js";

/** The permissions screen of setup, on its own: to see what is on and change it later. */
export const command: Command = {
  help: [
    {
      name: "permissions",
      summary: "See and change what Varys may use",
      details:
        "On a Mac: the microphone, and what its chats may do in your apps. Anywhere: whether it asks out loud before a chat does something risky.",
    },
  ],
  run: async (_args, { output, env, paths }) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      output.err("`varys permissions` needs a terminal, as you pick what to turn on there.");
      return 1;
    }
    const { colorLevel } = await import("../view/text.js");
    const { createPrompter, WizardCancelled } = await import("../wizard/prompts.js");
    const { permissionsStep } = await import("../wizard/steps/permissions.js");
    const { builtMacAudio } = await import("../../sensors/mac-audio.js");
    const prompter = createPrompter(
      process.stdin,
      process.stdout,
      colorLevel(process.stdout.getColorDepth?.() ?? 1, env),
    );
    try {
      // The Mac audio helper asks for the microphone; setup or a start built it.
      const helper = await builtMacAudio(join(paths.home, "bin")).catch(() => undefined);
      await permissionsStep(prompter, {
        env,
        configPath: paths.config,
        ...defined({ helper }),
      });
      return 0;
    } catch (error) {
      if (error instanceof WizardCancelled) return 130;
      throw error;
    } finally {
      prompter.close();
    }
  },
};
