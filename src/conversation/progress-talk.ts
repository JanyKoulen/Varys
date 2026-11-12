/**
 * While Claude works on a spoken request, the user hears nothing between the live voice's
 * "On it." and the answer, often ten seconds or more, which feels like Varys stopped
 * listening. Varys fills that wait the way a person would, with a few words about what is
 * going on ("Searching the web."), taken from the tools Claude uses, without a model call.
 * Varys knows no apps: a connector is called by its own name ("Using Gmail.") and a site by
 * its address ("Opening Wikipedia.").
 */

/** The lines said about the work that name no connector or site, to have them ready at once. */
export const progressPhrases: readonly string[] = [
  "Working in the browser.",
  "Looking that up.",
  "Searching the web.",
  "Reading a web page.",
  "Looking through the files.",
  "Making the changes.",
  "Working on it.",
];

/** The line that only says Claude is busy, not what it is doing. */
const genericLine = "Working on it.";

/** The agent's own browser tools, which open and use web pages. */
import { isVarysTool } from "../core/varys-tools.js";

const browserTools = "mcp__claude-in-chrome__";

/** A few words about what a tool call is doing, or undefined for one not worth saying. */
export function progressLine(tool: string, input?: string): string | undefined {
  const name = tool.toLowerCase();
  // Finding tools, writing the reply and talking to the user say nothing about the work.
  if (name === "toolsearch" || name === "structuredoutput" || name === "skill") return undefined;
  if (isVarysTool(name)) return undefined;
  if (name.startsWith(browserTools)) {
    const site = siteOf(input);
    if (site !== undefined && /navigate|tabs_create|browser_batch/.test(name)) {
      return `Opening ${site}.`;
    }
    return "Working in the browser.";
  }
  if (name.startsWith("mcp__")) {
    const connector = connectorName(tool);
    return connector === undefined ? "Looking that up." : `Using ${connector}.`;
  }
  if (name === "websearch" || name === "web_search") return "Searching the web.";
  if (name === "webfetch") {
    const site = siteOf(input);
    return site === undefined ? "Reading a web page." : `Reading ${site}.`;
  }
  if (name === "read" || name === "grep" || name === "glob") return "Looking through the files.";
  if (name === "edit" || name === "write" || name === "file_change") return "Making the changes.";
  if (name === "bash" || name === "shell") return genericLine;
  return undefined;
}

/**
 * A connector's name as the user's setup calls it, for an MCP tool: "Gmail" for
 * `mcp__claude_ai_Gmail__search_threads`, "google calendar" for
 * `mcp__google_calendar__list_events`. Undefined when the name says nothing a person would say.
 */
export function connectorName(tool: string): string | undefined {
  const server = /^mcp__(.+?)__/.exec(tool)?.[1];
  if (server === undefined) return undefined;
  const words = server
    // Claude Code's prefixes for claude.ai connectors and for a plugin's servers.
    .replace(/^claude_ai_/i, "")
    .replace(/^plugin_[^_]+_/i, "")
    .split(/[-_\s]+/)
    .filter((word) => word !== "" && !/^(?:mcp|server)$/i.test(word));
  if (words.length === 0 || words.length > 4) return undefined;
  return words.join(" ");
}

/** The site a URL in the tool's input is on, as it would be said: "Wikipedia". */
function siteOf(input: string | undefined): string | undefined {
  const host = /https?:\/\/([^/\s"'?#]+)/i.exec(input ?? "")?.[1]?.toLowerCase();
  if (host === undefined) return undefined;
  const labels = host.replace(/^www\./, "").split(".");
  // The name before the top-level domain, or before both parts of one such as ".co.uk".
  const second = labels.length >= 3 && labels.at(-2)?.length === 2 ? labels.at(-3) : labels.at(-2);
  const word = second ?? labels[0];
  if (word === undefined || word === "") return undefined;
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export interface ProgressTalkOptions {
  /** Says a line in Varys's voice, after whatever is being said. */
  say: (text: string) => void;
  now: () => number;
  /**
   * Whether Varys is speaking right now. A line fills a silence: it waits until Varys has been
   * quiet for `quietMs`, so it doesn't follow straight on from the live voice's "On it." and
   * hold up an answer that comes a moment later.
   */
  speaking?: () => boolean;
  /** Nothing is said this soon after the hand-off: a quick answer needs no filler. */
  firstAfterMs?: number;
  /**
   * "Working on it." says nothing the live voice's "On it." didn't, so it waits longer: only a
   * long wait needs it.
   */
  genericAfterMs?: number;
  /** How long Varys has to have been quiet before a line is said, with `speaking`. */
  quietMs?: number;
  /** Lines are at least this far apart. */
  gapMs?: number;
  /** At most this many lines for one request. */
  maxLines?: number;
}

export interface ProgressTalk {
  /** Claude started using a tool. */
  tool(name: string, input?: string): void;
  /** Claude's own words have started, or the work is over: nothing more is said. */
  stop(): void;
}

/** How often Varys's speaking is checked, while it is watched. */
const watchMs = 200;

/** Says what Claude is doing while the user waits, sparingly. */
export function createProgressTalk(options: ProgressTalkOptions): ProgressTalk {
  const firstAfterMs = options.firstAfterMs ?? 2000;
  const genericAfterMs = Math.max(firstAfterMs, options.genericAfterMs ?? 8000);
  // Without a way to tell, the hand-off is taken as the start of the silence.
  const quietMs = options.speaking === undefined ? 0 : (options.quietMs ?? 3000);
  const gapMs = options.gapMs ?? 10_000;
  const maxLines = options.maxLines ?? 2;
  const startedAt = options.now();
  const said = new Set<string>();
  let lastAt: number | undefined;
  let stopped = false;
  /** Since when Varys has been quiet, or undefined while it speaks. */
  let quietSince: number | undefined = startedAt;
  /** The line for what Claude is doing now, said once the wait is long and quiet enough. */
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const say = (line: string) => {
    if (stopped || said.has(line) || said.size >= maxLines) return;
    const at = options.now();
    if (lastAt !== undefined && at - lastAt < gapMs) return;
    lastAt = at;
    said.add(line);
    options.say(line);
  };

  const listen = () => {
    if (options.speaking?.() === true) quietSince = undefined;
    else quietSince ??= options.now();
  };

  /** Says the pending line if it is time, or checks again when it may be. */
  const check = () => {
    clearTimeout(timer);
    timer = undefined;
    if (stopped || pending === undefined) return;
    listen();
    const at = options.now();
    const after = pending === genericLine ? genericAfterMs : firstAfterMs;
    const early = Math.max(
      after - (at - startedAt),
      quietSince === undefined ? watchMs : quietMs - (at - quietSince),
    );
    if (early <= 0) {
      const line = pending;
      pending = undefined;
      say(line);
      return;
    }
    // Without a way to tell whether Varys speaks, only the time matters: the line is due then.
    timer =
      options.speaking === undefined
        ? setTimeout(() => {
            const line = pending;
            pending = undefined;
            if (line !== undefined) say(line);
          }, early)
        : setTimeout(check, Math.min(early, watchMs));
    timer.unref?.();
  };

  // Varys's own words while Claude starts, e.g. the live voice's "On it.", are noticed even
  // before there is a line to say.
  const watcher =
    options.speaking === undefined
      ? undefined
      : setInterval(() => {
          if (pending === undefined) listen();
        }, watchMs);
  watcher?.unref?.();

  return {
    tool(name, input) {
      if (stopped) return;
      // Claude talking to the user itself counts as Varys having said something.
      if (isVarysTool(name)) {
        lastAt = options.now();
        return;
      }
      const line = progressLine(name, input);
      if (line === undefined) return;
      // The latest step is what Claude is doing now.
      pending = line;
      check();
    },
    stop() {
      stopped = true;
      pending = undefined;
      clearTimeout(timer);
      clearInterval(watcher);
    },
  };
}
