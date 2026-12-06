import { accessibilityRule } from "./mac-access.js";

// The rules every run Varys starts follows, whether a routine or the user's spoken request.

export const riskyActions =
  "anything hard to undo or that reaches other people (sending a message or email, deleting, " +
  "buying, pushing code, changing settings)";

/**
 * What Varys's runs and chats ask out loud through Claude Code's own permission check (the
 * ask-first rules and checks, and the hooks that ask). Asking first in words as well would ask
 * the user twice, and a yes said to Claude in words can't lift a step auto mode stopped anyway.
 */
export const checkedActions =
  "Claude Code's permission check asks the user out loud, through Varys, before anything that " +
  "sends a message or email, deletes, buys or pushes code";

/**
 * What a run can't see for itself about the tools it has: which ones aren't loaded yet, and why a
 * page opened from a shell is no use. Which tool fits the job is the agent's call. It names kinds
 * of tools, never a particular app or site.
 */
export const toolsNote = [
  "Connectors, MCP tools and browser tools may not be loaded yet: ToolSearch finds them.",
  "Open websites with your browser tools, since a page opened with a shell command or `open` can't",
  "be read or used. Runs Varys starts can't use computer use; the varys screen tool scrolls,",
  "switches apps, presses things by their words and types on this computer instead.",
  accessibilityRule(),
]
  .filter((line) => line !== "")
  .join("\n");

/**
 * For runs nobody watches, such as routines: nobody is there to say "try again". A step that may
 * pass on its own gets a few more tries with a growing wait, the way workflow tools retry (n8n's
 * Retry On Fail, Step Functions' Retry with backoff); one that waiting won't fix is reached
 * another way. Never what would do something twice.
 */
export const tryAgainRule = [
  "Nobody is watching this run. When a step fails, read why. If it may pass on its own, such as",
  "a device or app that isn't ready yet, a timeout or a dropped connection, try it again after",
  "`sleep 5`, then 10, then 20 (a longer sleep is refused). If waiting won't fix it, reach the",
  "same goal another way. Never try again what was refused or what would do something twice,",
  "such as sending a message.",
].join("\n");

/**
 * For runs with the user's own tools. A job only computer use can do goes to a new chat the user
 * drives, never to whichever other chat happens to be open: Claude Code's own session tools are
 * turned off in these runs for that reason.
 */
export const computerUseElsewhere =
  "If screen can't do the job and only computer use can, open a new chat for it with open_chat.";
