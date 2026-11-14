import type { Command } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "hooks",
      args: "[install|remove|status]",
      summary:
        "Manage the Claude Code and Codex hooks that call `varys notify` and `varys approve`",
      examples: ["varys hooks status"],
    },
  ],
  run: async (args, { output, env }) => {
    const { defaultCliCommand } = await import("../../setup/doctor.js");
    const { hookLocations, hookStatus, updateHooks } = await import("../../setup/hooks.js");
    const { claudePluginId, claudePluginInstalled } = await import("../../setup/plugin.js");
    const locations = hookLocations(env);
    // Claude Code gets its hooks with the Varys plugin; adding them here too would run each twice.
    const plugin = args[0] === "remove" ? false : await claudePluginInstalled();
    const pluginNote = `Claude Code hooks: from the Varys plugin (\`claude plugin disable ${claudePluginId}\` turns them off).`;
    switch (args[0]) {
      case "install": {
        if (plugin) output.out(pluginNote);
        const problems = await updateHooks({
          locations,
          cli: defaultCliCommand(),
          say: output.out,
          ...(plugin ? { only: "codex" as const } : {}),
        });
        return problems === 0 ? 0 : 1;
      }
      case "remove":
        return (await updateHooks({ locations, say: output.out })) === 0 ? 0 : 1;
      case "status":
      case undefined: {
        const status = await hookStatus(locations);
        output.out(
          plugin
            ? pluginNote
            : `Claude Code hooks: ${status.claude ? "installed" : "not installed"}`,
        );
        output.out(`Codex notifications: ${status.codex ? "installed" : "not installed"}`);
        return 0;
      }
      default:
        output.err("Usage: varys hooks [install | remove | status]");
        return 2;
    }
  },
};
