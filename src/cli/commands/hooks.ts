import type { Command } from "../command.js";

export const command: Command = {
  help: [
    {
      name: "hooks",
      args: "[install|remove|status]",
      summary: "Install, remove or check the hooks that tell Varys what your agents do",
      details:
        "For Claude Code (unless its Varys plugin brings them), Codex, Gemini CLI, Cursor and OpenCode. Setup installs them.",
      examples: ["varys hooks status"],
    },
  ],
  run: async (args, { output, env, paths }) => {
    const { defaultCliCommand } = await import("../../setup/doctor.js");
    const { hookLocations, hookStatus, updateHooks } = await import("../../setup/hooks.js");
    const { claudePluginId, claudePluginInstalled, packageRoot } = await import(
      "../../setup/plugin.js"
    );
    const { connectMoreAgents, installedMoreAgents } = await import("../../setup/more-agents.js");
    const { leftOutAgents } = await import("../../setup/config.js");
    const { defaultExec } = await import("../../setup/setup.js");
    const { homedir } = await import("node:os");
    const locations = hookLocations(env);
    // Claude Code gets its hooks with the Varys plugin; adding them here too would run each twice.
    const plugin = args[0] === "remove" ? false : await claudePluginInstalled();
    const pluginNote = `Claude Code hooks: from the Varys plugin (\`claude plugin disable ${claudePluginId}\` turns them off).`;
    switch (args[0]) {
      case "install": {
        if (plugin) output.out(pluginNote);
        const cli = defaultCliCommand();
        // The agents the user left out in setup stay out.
        const leftOut: readonly string[] = await leftOutAgents(paths.config);
        const kept = <T extends string>(agents: readonly T[]) =>
          agents.filter((agent) => !leftOut.includes(agent));
        const problems = await updateHooks({
          locations,
          cli,
          say: output.out,
          agents: kept(plugin ? ["codex"] : ["claude-code", "codex"]),
        });
        const more = await connectMoreAgents({
          agents: kept(await installedMoreAgents(homedir())),
          userHome: homedir(),
          cli,
          say: output.out,
          cursorRunsClaudeHooks: (await hookStatus(locations)).claude,
          exec: defaultExec,
          packageRoot: packageRoot(),
        });
        return problems + more.problems === 0 ? 0 : 1;
      }
      case "remove": {
        const problems = await updateHooks({ locations, say: output.out });
        const more = await connectMoreAgents({ userHome: homedir(), say: output.out });
        return problems + more.problems === 0 ? 0 : 1;
      }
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
