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
 * The same order for every run, so what Varys can do doesn't depend on how it was asked. It
 * names kinds of tools, never a particular app or site: what the agent can reach is up to the
 * user's own setup. Websites get their own line: a run that opened a page with a shell command
 * could neither read nor use it.
 */
export const toolOrder = [
  "Check what you have before you start, including connectors and MCP tools that aren't loaded",
  "yet (search for them with ToolSearch), and use the most direct one that can do the job.",
  "First a connector, MCP tool or API.",
  "For a website without one, use your browser tools (search for them with ToolSearch if they",
  "aren't loaded): open the page in a new tab and read or use it there.",
  "Never open a website with shell commands, AppleScript or `open`, because you can't see or",
  "use the page that way.",
  "For an app on this computer that isn't a website, use shell commands or AppleScript. To read",
  "or use what its window shows, go through its accessibility tree (on a Mac, System Events UI",
  "scripting with osascript): read the elements, act on one, then read again to check it worked.",
  accessibilityRule(),
  "Computer use is the last resort, for what nothing else can reach, and runs Varys starts can't",
  "use it.",
]
  .filter((line) => line !== "")
  .join("\n");

/**
 * For runs nobody watches, such as routines: nobody is there to say "try again" or "try it
 * another way". A step that may pass on its own (a device that isn't ready yet, a busy app, a
 * timeout) gets a few more tries with a growing wait, the way workflow tools retry (n8n's Retry
 * On Fail, Step Functions' Retry with backoff). One that waiting won't fix (something missing,
 * a device that isn't the one expected) isn't repeated: the run works out why and reaches the
 * same goal another way, as a person would. Never what would do something twice.
 */
export const tryAgainRule = [
  "When a step fails, read why before doing anything else.",
  "If it may pass on its own, such as a device or app that isn't ready yet or is busy, a",
  "timeout or a dropped connection, try it again after 5 seconds, then after 10, then after 20.",
  "To wait, run `sleep 5` (then 10, then 20) as a command of its own, when you can run commands;",
  "a longer sleep is refused.",
  "If waiting won't fix it, such as something missing, set up differently than you expected or",
  "the wrong device, don't run the same step again: reach the same goal another way, such as",
  "starting the app first or using another device that can do the job.",
  "Only when nothing works, say in a sentence what went wrong.",
  "Don't try again what was refused or blocked, or what would do something twice, such as",
  "sending a message.",
].join("\n");

/**
 * For runs with the user's own tools. A job only computer use can do goes to a new chat the user
 * drives, never to whichever other chat happens to be open: Claude Code's own session tools are
 * turned off in these runs for that reason.
 */
export const computerUseElsewhere = [
  "If only computer use can do the job, open a new chat for it with the varys open_chat tool.",
  "Pass work to the user's other chats only with Varys's handoff and tell tools.",
].join(" ");
