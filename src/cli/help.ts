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
      { name: "say", args: "<text>", summary: "Say something through Varys's speaker" },
      { name: "ask", args: "<question>", summary: "Ask out loud and print the spoken answer" },
      {
        name: "look",
        args: "[--photo]",
        summary:
          "Save the current camera frame and print its path; --photo takes a full-quality photo into ~/Pictures/Varys",
      },
      {
        name: "now",
        args: "[--place <place>]",
        summary:
          "What Varys senses right now: who is in view, what the microphone hears, the last minute and whether a conversation is open",
      },
      {
        name: "watch",
        args: "<duration> [--frames 4] [--place <place>]",
        summary:
          "Watch for a while, e.g. 3m, then print what happened and save the frames that differ most, printing their paths",
      },
      {
        name: "when",
        args: "[<event> --say <line>] [--place <place>] [--within 2h]",
        summary:
          "Wait once for an event, such as doorbell or person_entered, and say the line when it happens; alone, list what Varys waits for",
      },
      {
        name: "learn",
        args: "[voice|face]",
        summary:
          "Learn your voice from a few sentences, or your face from a few seconds at the camera, in place of what Varys learned before; alone, both (--place <place>). Varys must be running",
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
      },
      {
        name: "agents",
        args: "[rename <agent> <name>]",
        summary: "List open agent sessions and what each is doing, or rename one",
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
      },
      {
        name: "trace",
        args: "--timing",
        summary:
          "How fast Varys answered over the last week: each step of a reply, from when you stopped talking; add --since-start for only since Varys last started, e.g. after an update",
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
      { name: "check", args: "[folder]", summary: "Check routine files for problems" },
      {
        name: "emit",
        args: "<event> [data]",
        summary: "Send a custom event to routines with a matching on: <event>",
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
