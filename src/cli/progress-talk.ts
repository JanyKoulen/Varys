/**
 * While Claude works on a spoken request, the user hears nothing between the live voice's
 * "On it." and the answer, often ten seconds or more, which feels like Varys stopped
 * listening. Varys fills that wait the way a person would, with a few words about what is
 * going on ("Checking your email."), taken from the tools Claude uses, without a model call.
 */

/** A few words about what a tool call is doing, or undefined for one not worth saying. */
export function progressLine(tool: string, input?: string): string | undefined {
  const name = tool.toLowerCase();
  // Finding tools, writing the reply and talking to the user say nothing about the work.
  if (name === "toolsearch" || name === "structuredoutput" || name === "skill") return undefined;
  if (name.startsWith("mcp__varys__")) return undefined;
  if (name.startsWith("mcp__claude-in-chrome__")) {
    const site = siteOf(input);
    if (site !== undefined && /navigate|tabs_create|browser_batch/.test(name)) {
      return `Opening ${site}.`;
    }
    return "Working in Chrome.";
  }
  const server = /^mcp__(.+?)__/.exec(name)?.[1] ?? "";
  if (/gmail|mail|outlook/.test(server)) return "Checking your email.";
  if (/calendar/.test(server)) return "Looking at your calendar.";
  if (/spotify|music/.test(server)) return "Finding it on Spotify.";
  if (/drive|docs|sheets/.test(server)) return "Looking in your Drive.";
  if (/slack/.test(server)) return "Checking Slack.";
  if (/github/.test(server)) return "Checking GitHub.";
  if (/linear|jira|asana|notion|atlassian/.test(server)) return "Looking that up.";
  if (server !== "") return "Looking that up.";
  if (name === "websearch" || name === "web_search") return "Searching the web.";
  if (name === "webfetch") {
    const site = siteOf(input);
    return site === undefined ? "Reading a web page." : `Reading ${site}.`;
  }
  if (name === "read" || name === "grep" || name === "glob") return "Looking through the files.";
  if (name === "edit" || name === "write" || name === "file_change") return "Making the changes.";
  if (name === "bash" || name === "shell") return "Working on it.";
  return undefined;
}

/** The site a URL in the tool's input is on, as it would be said: "Spotify", "YouTube". */
function siteOf(input: string | undefined): string | undefined {
  const host = /https?:\/\/([^/\s"'?#]+)/i.exec(input ?? "")?.[1]?.toLowerCase();
  if (host === undefined) return undefined;
  const labels = host.replace(/^www\./, "").split(".");
  // "open.spotify.com" is Spotify; "bbc.co.uk" is BBC.
  const second = labels.length >= 3 && labels.at(-2)?.length === 2 ? labels.at(-3) : labels.at(-2);
  const word = second ?? labels[0];
  if (word === undefined || word === "") return undefined;
  return known[word] ?? word.charAt(0).toUpperCase() + word.slice(1);
}

const known: Record<string, string> = {
  youtube: "YouTube",
  github: "GitHub",
  hbomax: "HBO Max",
  linkedin: "LinkedIn",
  google: "Google",
  x: "X",
};

export interface ProgressTalkOptions {
  /** Says a line in Varys's voice, after whatever is being said. */
  say: (text: string) => void;
  now: () => number;
  /** Nothing is said this soon after the hand-off: a quick answer needs no filler. */
  firstAfterMs?: number;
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

/** Says what Claude is doing while the user waits, sparingly. */
export function createProgressTalk(options: ProgressTalkOptions): ProgressTalk {
  const firstAfterMs = options.firstAfterMs ?? 2000;
  const gapMs = options.gapMs ?? 10_000;
  const maxLines = options.maxLines ?? 2;
  const startedAt = options.now();
  const said = new Set<string>();
  let lastAt: number | undefined;
  let stopped = false;
  /** A line held back because the work had only just started: said if it is still going. */
  let held: { line: string; timer: ReturnType<typeof setTimeout> } | undefined;

  const say = (line: string) => {
    if (stopped || said.has(line) || said.size >= maxLines) return;
    const at = options.now();
    if (lastAt !== undefined && at - lastAt < gapMs) return;
    lastAt = at;
    said.add(line);
    options.say(line);
  };

  return {
    tool(name, input) {
      if (stopped) return;
      // Claude talking to the user itself counts as Varys having said something.
      if (name.toLowerCase().startsWith("mcp__varys__")) {
        lastAt = options.now();
        return;
      }
      const line = progressLine(name, input);
      if (line === undefined) return;
      const early = firstAfterMs - (options.now() - startedAt);
      if (early <= 0) {
        say(line);
        return;
      }
      if (held !== undefined) return;
      const timer = setTimeout(() => {
        held = undefined;
        say(line);
      }, early);
      timer.unref?.();
      held = { line, timer };
    },
    stop() {
      stopped = true;
      clearTimeout(held?.timer);
      held = undefined;
    },
  };
}
