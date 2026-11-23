import { parseArgs } from "node:util";
import { errorMessage } from "../../core/unknown.js";
import type { Command } from "../command.js";

/**
 * Opens today's conversation with Varys: the chat itself where it shows in the Claude app, else a
 * copy in the agent, in the general folder, so reading it or asking about it there leaves Varys's
 * own conversation alone.
 */
export const command: Command = {
  help: [
    {
      name: "today",
      args: "[--print]",
      summary: "Open today's conversation with Varys",
      details:
        "It opens in the Claude app where that is installed, or else as a copy in Claude Code, to read and ask about.",
      options: [["--print", "Print the link or command instead of opening it"]],
      examples: ["varys today"],
    },
  ],
  run: async (args, context) => {
    const { output, paths, interactive, now, openLink, env } = context;
    const { values } = parseArgs({ args, options: { print: { type: "boolean" } } });
    const { createDayBook, dayBookFile } = await import("../../memory/day-session.js");
    const { resumeCommand } = await import("../../chats/resume.js");
    const book = createDayBook({ file: dayBookFile(paths) });
    const saved = book.saved();
    const at = (now ?? (() => new Date()))().getTime();
    if (saved === undefined || saved.day !== book.dayOf(at)) {
      output.out("Nothing has been said to Varys today yet.");
      return 0;
    }
    // The Claude desktop app lists a chat once it is opened there, so the chat itself opens in it.
    const { hasClaudeDesktop, moveTodayToDesktop, openInClaudeDesktop } = await import(
      "../../chats/desktop-app.js"
    );
    const openInDesktop =
      "openInDesktop" in context
        ? context.openInDesktop
        : hasClaudeDesktop(env)
          ? openInClaudeDesktop
          : undefined;
    if (
      saved.agent === "claude-code" &&
      openInDesktop !== undefined &&
      values.print !== true &&
      interactive === true
    ) {
      const moved = await moveTodayToDesktop({
        book,
        folder: paths.agent,
        at,
        letGo: () => context.client.letGo(),
        open: openInDesktop,
      });
      if (moved.ok) {
        output.out(`Opened today's chat in the Claude app, as "${moved.name}".`);
        return 0;
      }
      if (moved.reason === "answering") {
        output.out("Varys is answering in today's chat right now. Try again in a moment.");
        return 1;
      }
      // A copy in a terminal is no help here: the user wants the chat itself in the app.
      if (moved.reason === "busy") {
        output.out(
          "Varys is still using today's chat. It can move to the Claude app once Varys has been quiet for a few minutes; try again then.",
        );
        return 1;
      }
      output.err(`Could not open it in the Claude app (${moved.detail ?? "it didn't say why"}).`);
    }
    if (saved.shown !== undefined) {
      const { name, url } = saved.shown;
      output.out(`Today's chat is in the Claude app, as "${name}": ${url}`);
      if (values.print === true || interactive !== true) return 0;
      try {
        await (openLink ?? (await import("../wizard/terminal.js")).openUrl)(url);
      } catch (error) {
        output.err(`Could not open it: ${errorMessage(error)}`);
        return 1;
      }
      return 0;
    }
    const opens = resumeCommand(saved.agent, saved.sessionId, undefined, { fork: true });
    if (opens === undefined) {
      output.out(
        `Today's conversation is ${saved.agent} session ${saved.sessionId}, in ${paths.agent}.`,
      );
      return 0;
    }
    const command = resumeCommand(saved.agent, saved.sessionId, paths.agent, { fork: true });
    if (values.print === true || interactive !== true) {
      output.out(command ?? opens);
      return 0;
    }
    const { spawn } = await import("node:child_process");
    return new Promise((resolve) => {
      // The agent's own command line, already quoted for a shell.
      const child = spawn(opens, { cwd: paths.agent, stdio: "inherit", shell: true });
      child.on("error", (error) => {
        output.err(`Could not open it: ${error.message}. Run it yourself: ${command ?? opens}`);
        resolve(1);
      });
      child.on("close", (code) => resolve(code ?? 0));
    });
  },
};
