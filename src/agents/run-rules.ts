import { accessibilityRule } from "./mac-access.js";

// The rules every run Varys starts follows, whether a routine or the user's spoken request.

export const riskyActions =
  "anything hard to undo or that reaches other people (sending a message or email, deleting, " +
  "buying, pushing code, changing settings)";

/**
 * What Varys's runs and chats ask out loud through the agent's permission check: Claude Code's
 * ask-first rules and checks and the hooks that ask, Codex's hook for the same ask-first rules.
 * Asking first in words as well would ask the user twice, and a yes said to Claude in words
 * can't lift a step auto mode stopped anyway.
 */
export const checkedActions =
  "The permission check asks the user out loud, through Varys, before anything that sends a " +
  "message or email, deletes, buys or pushes code";

/**
 * The user may be at this computer, working in another window: a job they only need done (the
 * music, the volume, a reminder) is done behind it, and an app comes to the front only when they
 * need to see what it shows. The way the platforms split the two: MPRIS keeps Raise apart from
 * Play and Next, App Intents run in the background unless an intent asks for the foreground.
 */
export const backgroundRule = [
  "The user may be working at this computer. A job they only need done, such as the music, the",
  "volume or a reminder, happens behind their window: through a connector, the app's own",
  "commands or a command line, without bringing the app forward. Bring an app to the front only",
  'when they need to see it ("open", "show me", "switch to"), and if one comes forward anyway,',
  "put back the app they were in.",
].join("\n");

/**
 * A missing connector or plugin, or a step that failed, is not the end of a job: some agents stop
 * there and say they can't. A command the user wrote down is the surest way, so it comes before
 * clicking through an app, and a site with no connector still opens in the browser.
 */
const otherWaysRule = [
  "No connector or plugin for an app or site isn't a dead end. Before you say you can't, try",
  "the other ways you have: a command or script the user's profile or your instructions give",
  "comes before clicking through an app, and a website still opens in the browser, where you",
  "can read it. When one way fails, try the next.",
].join("\n");

/**
 * What a run can't see for itself about the tools it has: which ones aren't loaded yet, and why a
 * page opened from a shell is no use. Which tool fits the job is the agent's call. It names kinds
 * of tools, never a particular app or site.
 */
export const toolsNote = [
  "Connectors, MCP tools and browser tools may not be loaded yet: ToolSearch finds them.",
  otherWaysRule,
  backgroundRule,
  "Open websites with your browser tools, since a page opened with a shell command or `open` can't",
  "be read or used.",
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
 * For runs with the user's own tools. Whether a run has computer use depends on the agent and
 * how it is set up (a Claude Code run Varys starts has none; Codex may have its own plugin), so
 * the run judges from the tools it has. A job only computer use can do, in a run without it,
 * goes to a new chat the user drives, never to whichever other chat happens to be open: Claude
 * Code's own session tools are turned off in these runs for that reason.
 */
export const computerUseElsewhere =
  "For moves on this computer's screen, use the varys screen tool. Without browser tools of " +
  "your own, open a site with its open step and read the page with its list step. If a job " +
  "needs computer use and this run has no computer use tools of its own, open a new chat for " +
  "it with open_chat.";
