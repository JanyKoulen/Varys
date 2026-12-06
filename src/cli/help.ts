import { closestName } from "../core/spelling.js";
import type { CommandHelp } from "./command.js";
import { type CommandName, commandNames, loadCommand } from "./commands/index.js";

/**
 * What `varys --help` prints: what Varys is, a few things to say to it, and the commands,
 * grouped by what a person wants to do, with the ones agents' hooks call last. Each command's
 * own words live with its code, in ./commands.
 */

interface Group {
  title: string;
  /** The commands under it, in the order the help lists them. */
  commands: readonly CommandName[];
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
      "setup",
      "start",
      "stop",
      "status",
      "view",
      "today",
      "doctor",
      "permissions",
      "update",
      "uninstall",
    ],
  },
  {
    title: "Speak, look and listen from a terminal",
    commands: ["say", "ask", "look", "now", "watch", "when", "learn", "screen"],
  },
  {
    title: "Your agent chats",
    commands: ["tell", "agents", "reset", "trace"],
  },
  {
    title: "Devices",
    commands: ["camera", "console", "use", "devices", "adapters", "pair", "trust"],
  },
  {
    title: "Routines",
    commands: ["check", "emit"],
  },
  {
    title: "Called by your agents (setup connects these; you don't need to run them)",
    commands: ["hooks", "notify", "approve", "allowed", "mcp"],
  },
];

/** Every command, in the order `varys --help` lists them. */
export const listedCommands: readonly CommandName[] = groups.flatMap((group) => group.commands);

/** What a command's help says, or nothing for a name that isn't a command. */
async function helpOf(name: string): Promise<readonly CommandHelp[]> {
  return (await loadCommand(name))?.help ?? [];
}

const width = 92;
const nameColumn = 22;

/** Breaks words into lines no wider than `room`, keeping a `command` on one line. */
function wrap(text: string, room: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.match(/[^\s`]*`[^`]*`\S*|\S+/g) ?? []) {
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
export async function usage(): Promise<string> {
  const listings = await Promise.all(
    groups.map(async (group) => {
      const helps = await Promise.all(group.commands.map(helpOf));
      return [`${group.title}:`, ...helps.flat().map(listed)].join("\n");
    }),
  );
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
    ...listings,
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
export async function helpFor(name: string): Promise<string | undefined> {
  const entries = await helpOf(name);
  if (entries.length === 0) return undefined;
  const lines: string[] = [];
  for (const entry of entries) {
    if (lines.length > 0) lines.push("");
    lines.push(`Usage: varys ${entry.name}${entry.args === undefined ? "" : ` ${entry.args}`}`);
    const about = /[.!?]$/.test(entry.summary) ? entry.summary : `${entry.summary}.`;
    lines.push(
      "",
      ...wrap(entry.details === undefined ? about : `${about} ${entry.details}`, width),
    );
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

/** The command a mistyped one most likely meant, e.g. `start` for `strat`. */
export function closestCommand(typed: string): string | undefined {
  return closestName(typed.replace(/^-+/, ""), commandNames);
}
