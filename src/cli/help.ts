/**
 * What `varys --help` prints: what Varys is, a few things to say to it, and the commands,
 * grouped by what a person wants to do, with the ones agents' hooks call last.
 */

export interface CommandHelp {
  /** The command as typed, e.g. `look`. */
  name: string;
  /** What follows the name, e.g. `[--photo]`. */
  args?: string;
  /** What it does, in plain words. */
  summary: string;
  /** Options `varys <name> --help` lists, beyond what the summary says. */
  options?: readonly (readonly [flag: string, what: string])[];
  /** Ways to run it, shown by `varys <name> --help`. */
  examples?: readonly string[];
}

interface Group {
  title: string;
  commands: readonly CommandHelp[];
}

const intro = `Varys gives your agent ears, eyes and a voice.

It listens through a microphone, watches through a camera and speaks through a speaker, on
this computer or a phone. What you say goes to Claude Code (or another agent you use), which
does the work, and Varys says the answer out loud. Varys isn't an agent itself: it is the
senses and the voice your agent plugs into.

Say "Hey Varys", then for example:
  "Is it going to rain today?"
  "What's running?"                   what each of your Claude Code chats is doing
  "Tell the website chat to fix the footer"
  "Tell me when the doorbell rings"
  "Watch me do ten squats"
  "What can you do?"
When one of your Claude Code chats finishes or needs a yes, Varys says so out loud, and you
can answer it from across the room.`;

const groups: readonly Group[] = [
  {
    title: "Start here",
    commands: [
      {
        name: "setup",
        summary:
          "Guided setup in a terminal: connect your agents, pick the voice, add the OpenAI key; with options or without a terminal, create ~/.varys, download local models, connect your agents and check it all (--local for on-device voices, --agent codex, --agent none for no agent of Varys's own, --skip-models)",
      },
      {
        name: "start",
        summary:
          'Run Varys: console, phones, cameras, "Hey Varys" and routines (--port 8443, --verbose to also show the trace in the terminal)',
      },
      { name: "view", summary: "Open the live view (what `varys` alone does in a terminal)" },
      {
        name: "today",
        args: "[--print]",
        summary:
          "Open today's conversation with Varys: the chat itself in the Claude app, or else a copy in Claude Code to read and ask about; --print shows the link or command instead",
        examples: ["varys today"],
      },
      {
        name: "doctor",
        summary: "Check each piece of the setup and print a fix for anything wrong",
      },
      {
        name: "permissions",
        summary:
          "On a Mac, see and turn on what Varys's chats may do in your apps: Accessibility, Automation, Screen Recording, Full Disk Access",
      },
    ],
  },
  {
    title: "Speak, look and listen from a terminal",
    commands: [
      {
        name: "say",
        args: "<text>",
        summary: "Say something through Varys's speaker",
        options: [["--device <id>", "Say it through this speaker, or a place's"]],
        examples: ['varys say "The build is green."'],
      },
      {
        name: "ask",
        args: "<question>",
        summary: "Ask out loud and print the spoken answer",
        options: [
          ["--device <id>", "Ask through this speaker and microphone, or a place's"],
          ["--from <name>", 'Who is asking, said first: "<name> asks: …"'],
          ["--timeout 60s", "How long to wait for an answer"],
        ],
        examples: ['varys ask "Should I push to main?"'],
      },
      {
        name: "look",
        args: "[--photo]",
        summary:
          "Save the current camera frame and print its path; --photo takes a full-quality photo into ~/Pictures/Varys",
        options: [
          ["--device <id>", "Use this camera, or a place's"],
          ["--out <file>", "Save the frame here instead"],
        ],
        examples: ["varys look", "varys look --photo"],
      },
      {
        name: "now",
        args: "[--place <place>]",
        summary:
          "What Varys senses right now: who is in view, what the microphone hears, the last minute and whether a conversation is open",
        examples: ["varys now"],
      },
      {
        name: "watch",
        args: "<duration> [--frames 4] [--place <place>]",
        summary:
          "Watch for a while, e.g. 3m, then print what happened and save the frames that differ most, printing their paths",
        options: [["--out <folder>", "Save the frames here instead"]],
        examples: ["varys watch 3m", "varys watch 30s --frames 2"],
      },
      {
        name: "when",
        args: "[<event> --say <line>] [--place <place>] [--within 2h] [--cancel]",
        summary:
          "Wait once for an event, such as doorbell or person_entered, and say the line when it happens; alone, list what Varys waits for; --cancel stops waiting for it",
        examples: [
          'varys when doorbell --say "Someone is at the door."',
          'varys when person_entered --say "Welcome back." --within 2h',
          "varys when",
          "varys when --cancel doorbell",
        ],
      },
      {
        name: "learn",
        args: "[voice|face]",
        summary:
          "Learn your voice from a few sentences, or your face from a few seconds at the camera, in place of what Varys learned before; alone, both (--place <place>). Varys must be running",
        examples: ["varys learn", "varys learn voice"],
      },
    ],
  },
  {
    title: "Your agent chats",
    commands: [
      {
        name: "tell",
        args: "[--to <session>] <words>",
        summary:
          'Pass words to a running Claude Code session, as "tell <session> …" does by voice; its answer is said out loud',
        examples: ['varys tell --to website "the tests can wait"'],
      },
      {
        name: "agents",
        args: "[rename <agent> <name>]",
        summary: "List open agent sessions and what each is doing, or rename one",
        options: [["--hours <n>", "Every session active in the last n hours, ended ones too"]],
        examples: ["varys agents", "varys agents rename my-app Zapper"],
      },
      {
        name: "reset",
        summary: "Start fresh: end open conversations and forget the agent's context",
      },
      {
        name: "trace",
        args: "[--all] [--private]",
        summary:
          "Print the last conversation from today's trace: what was heard, what the agent was asked, each tool it used and what it answered; your profile and the words Varys ignored are left out, so it can be shared, unless you add --private",
        examples: ["varys trace", "varys trace --all"],
      },
      {
        name: "trace",
        args: "--timing",
        summary:
          "How fast Varys answered over the last week: each step of a reply, from when you stopped talking; add --since-start for only since Varys last started, e.g. after an update",
        examples: ["varys trace --timing --since-start"],
      },
    ],
  },
  {
    title: "Devices",
    commands: [
      {
        name: "use",
        args: "[<role> <device>]",
        summary:
          "Pick the microphone, camera or speaker from any device, e.g. `varys use camera phone`; `auto` lets Varys pick (--place <place>)",
        examples: ["varys use", "varys use camera phone", "varys use mic auto"],
      },
      {
        name: "pair",
        summary:
          "A one-time code to pair a device without a browser, such as a small board, with where it connects (see docs/devices.md)",
      },
    ],
  },
  {
    title: "Routines",
    commands: [
      {
        name: "check",
        args: "[folder]",
        summary: "Check routine files for problems",
        examples: ["varys check"],
      },
      {
        name: "emit",
        args: "<event> [data]",
        summary: "Send a custom event to routines with a matching on: <event>",
        options: [
          ["--device <id>", "The device it comes from, which sets its place"],
          ["--source <name>", "Who sent it"],
        ],
        examples: ['varys emit build_failed "3 tests fail"'],
      },
    ],
  },
  {
    title: "Called by your agents (setup connects these; you don't need to run them)",
    commands: [
      {
        name: "hooks",
        args: "[install|remove|status]",
        summary:
          "Manage the Claude Code and Codex hooks that call `varys notify` and `varys approve`",
        examples: ["varys hooks status"],
      },
      {
        name: "notify",
        summary: "Announce an agent hook event (reads the hook payload on stdin)",
      },
      {
        name: "approve",
        summary:
          'Claude Code\'s PermissionRequest and PermissionDenied hook: ask "Allow?" out loud and answer the prompt, or let Claude retry a step auto mode stopped (reads the hook payload on stdin)',
      },
      {
        name: "allowed",
        summary:
          "Claude Code's PreToolUse hook: let that retry run once, when the user said yes out loud (reads the hook payload on stdin)",
      },
      {
        name: "mcp",
        summary:
          "Serve say, look, now, watch, ask, when, learn, checkin and emit as an MCP server on stdio, for any agent (see docs/agents.md)",
      },
    ],
  },
];

/** Every command's help, in the order `varys --help` lists them. */
export const commandHelp: readonly CommandHelp[] = groups.flatMap((group) => group.commands);

const width = 92;
const nameColumn = 22;

/** Breaks words into lines no wider than `room`, keeping a `command` on one line. */
function wrap(text: string, room: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.match(/\S*`[^`]*`\S*|\S+/g) ?? []) {
    if (line !== "" && line.length + 1 + word.length > room) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

/** One command as `varys --help` lists it: the name, then the summary in a column. */
function listed(command: CommandHelp): string {
  const head = `  ${command.name}${command.args === undefined ? "" : ` ${command.args}`}`;
  const body = wrap(command.summary, width - nameColumn);
  const pad = " ".repeat(nameColumn);
  if (head.length < nameColumn) {
    const [first, ...rest] = body;
    return [`${head.padEnd(nameColumn)}${first ?? ""}`, ...rest.map((line) => pad + line)].join(
      "\n",
    );
  }
  return [head, ...body.map((line) => pad + line)].join("\n");
}

/** What `varys --help` prints. */
export function usage(): string {
  const sections = [
    intro,
    [
      "Usage: varys [<command>] [options]",
      "",
      ...wrap(
        "`varys` alone, in a terminal, opens the live view: your agents and sessions, routines, devices by place, what the camera sees, and step by step what Varys sends to agents and what comes back. It starts Varys if it isn't running (--verbose, --port as for start). On a computer that isn't set up yet, it runs the guided setup first.",
        width,
      ),
    ].join("\n"),
    ...groups.map((group) => [`${group.title}:`, ...group.commands.map(listed)].join("\n")),
    [
      "Options:",
      `${"  --device <id>".padEnd(nameColumn)}Pick a speaker, camera or microphone (say, look, ask)`,
      `${"  -h, --help".padEnd(nameColumn)}Show this help`,
      `${"  -v, --version".padEnd(nameColumn)}Show the version`,
    ].join("\n"),
  ];
  return sections.join("\n\n");
}

/** What `varys <name> --help` prints, or undefined for a name that isn't a command. */
export function helpFor(name: string): string | undefined {
  const entries = commandHelp.filter((command) => command.name === name);
  if (entries.length === 0) return undefined;
  const lines: string[] = [];
  for (const entry of entries) {
    if (lines.length > 0) lines.push("");
    lines.push(`Usage: varys ${entry.name}${entry.args === undefined ? "" : ` ${entry.args}`}`);
    lines.push("", ...wrap(entry.summary, width));
    if (entry.options !== undefined) {
      lines.push("", "Options:");
      for (const [flag, what] of entry.options) {
        const head = `  ${flag}`;
        lines.push(head.length < nameColumn ? head.padEnd(nameColumn) + what : `${head}  ${what}`);
      }
    }
    if (entry.examples !== undefined) {
      lines.push("", entry.examples.length === 1 ? "Example:" : "Examples:");
      for (const example of entry.examples) lines.push(`  ${example}`);
    }
  }
  return lines.join("\n");
}

/** How many single-letter changes turn `a` into `b`. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(
        Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = row;
  }
  return previous[b.length] ?? 0;
}

/** The command a mistyped one most likely meant, e.g. `start` for `strat`. */
export function closestCommand(typed: string): string | undefined {
  const word = typed.replace(/^-+/, "").toLowerCase();
  if (word === "") return undefined;
  let best: { name: string; distance: number } | undefined;
  for (const name of new Set(commandHelp.map((command) => command.name))) {
    const apart = name.startsWith(word) && word.length >= 2 ? 0 : distance(word, name);
    if (
      apart <= Math.min(2, Math.floor(name.length / 2)) &&
      (best === undefined || apart < best.distance)
    ) {
      best = { name, distance: apart };
    }
  }
  return best?.name;
}
