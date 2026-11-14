import type { SessionAgent } from "./kind.js";
import { runsProgram } from "./process.js";
import { sendToInbox } from "./session-inbox.js";

// Agents Varys doesn't start: `varys setup` connects their sessions, which then use Varys's
// tools and report through `varys notify --source <id>` (src/setup/more-agents.ts).

export const geminiCliAgent: SessionAgent = {
  id: "gemini-cli",
  label: "Gemini CLI",
  shortLabel: "Gemini",
  can: { deliver: false },
  isProcess: (command) => runsProgram(command, "gemini", "@google/gemini-cli"),
};

/** Cursor's hooks run in its editor's helper processes, which say nothing of Cursor by name. */
export const cursorAgent: SessionAgent = {
  id: "cursor",
  label: "Cursor",
  shortLabel: "Cursor",
  can: { deliver: false },
};

/**
 * OpenCode, through Varys's plugin for it (src/opencode): the plugin reports each session and
 * keeps an inbox for it, a Unix socket that takes Claude Code's inbox line, and passes the
 * socket to `varys notify` as VARYS_INBOX.
 */
export const openCodeAgent: SessionAgent = {
  id: "opencode",
  label: "OpenCode",
  shortLabel: "OpenCode",
  can: { deliver: true },
  inboxIn: (env) => env.VARYS_INBOX || undefined,
  deliver: (inbox, text) => sendToInbox(inbox, text),
  deliverNeeds: "Varys's OpenCode plugin, which `varys setup` installs",
  isProcess: (command) => runsProgram(command, "opencode", "opencode-ai"),
};

export const sessionAgents: readonly SessionAgent[] = [geminiCliAgent, cursorAgent, openCodeAgent];
