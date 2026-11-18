import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorCode } from "../core/unknown.js";
import { parseRoutine } from "../routines/routine.js";

/**
 * A routine setup offers in the user's own words. Ticking it writes `routines/<name>.md`, a file
 * the user can read and change like any other routine.
 */
export interface StarterRoutine {
  /** The file's name in routines/, without `.md`. */
  name: string;
  /** What the user ticks, e.g. "Greet me when I sit down". */
  label: string;
  /** One line on how it works, or what it needs. */
  detail: string;
  /** Ticked on a first setup. */
  byDefault: boolean;
  text: string;
  /** What setup wrote for it before: a file still holding one of these is setup's to change. */
  former?: readonly string[];
}

/** The `walk-in.md` setup used to write without asking, which said only "Welcome back". */
const firstWalkIn = `---
on: person_entered
greeting: "Welcome back"
attach_frame: true
model: haiku
cooldown: 30m
timeout: 3m
tools:
  - read
---
Someone just came into the room. Varys already said "Welcome back" out loud, so don't
greet them again. Look at the attached camera frame.

If you can see a person and memory/ has notes about the people who live here (names, how they
like to be greeted, what they were working on), use them, but only name someone if you're sure
it's them. If there's nothing to add, say nothing.

If you can't see anyone, say nothing.

You can make this routine do more: for example, add "- mcp: varys/say" under tools and say a
line as soon as something happens, "- mcp: github" and ask for the number of pull requests
waiting for review, or "- web" and ask for the weather.
`;

export const starterRoutines: readonly StarterRoutine[] = [
  {
    name: "agent-done",
    label: "Tell me when an agent finishes or needs me",
    detail: "Claude Code, Codex and the rest, in one short sentence.",
    byDefault: true,
    text: `---
on: agent_notification
model: haiku
timeout: 1m
---
One of the user's coding agents sent a notification: a chat finished, needs their input or
permission, or stopped. Say it in one short, natural sentence, such as "Claude Code finished
in api and is waiting for you." Leave out file paths, code and markdown.

If the recent events show Varys told the user the same thing in the last few minutes, reply
with ok: false and say nothing.
`,
  },
  {
    name: "walk-in",
    label: "Greet me when I sit down",
    detail: "says welcome back, then your next meeting if one is coming up.",
    byDefault: false,
    former: [firstWalkIn],
    text: `---
on: person_entered
greeting: "Welcome back"
attach_frame: true
model: haiku
cooldown: 30m
timeout: 2m
tools:
  - user
---
Someone just came into view, and Varys already said "Welcome back" out loud, so don't greet
them again. Look at the attached camera frame: if it isn't clearly the user, say nothing.

If their calendar has an event starting within the next hour, say what it is and when, in one
short sentence. Otherwise say nothing. Varys tells them itself what their chats did while they
were away, so leave that out.
`,
  },
  {
    name: "email",
    label: "Every 30 minutes, tell me about new email that matters",
    detail: "with the mail connector your agent has; quiet when nothing matters.",
    byDefault: false,
    text: `---
on: schedule
every: 30m
model: haiku
timeout: 2m
tools:
  - user
---
Look through the user's email for messages that arrived in the last 30 minutes, with the mail
tools you have. Tell them only about the ones that matter: a real person writing to them who
needs an answer, or something that can't wait. Say who it's from and what it's about, in one
sentence for all of them together.

Newsletters, receipts and automatic notifications don't matter. If nothing matters, or you
have no way to read their mail, reply with ok: false and say nothing.
`,
  },
  {
    name: "morning-brief",
    label: "A short morning brief at 8:30 on weekdays",
    detail: "today's meetings, urgent email and where you left off.",
    byDefault: false,
    text: `---
on: schedule
at: "08:30"
days: [mon, tue, wed, thu, fri]
timeout: 3m
tools:
  - user
  - read
---
Give the user a short morning brief, in at most three spoken sentences: their first meetings
today and when they start, anything urgent in their email, and where they left off, from
memory/left-off.md if it is there. Use the calendar and mail tools you have, and leave out
what you can't reach rather than saying so.
`,
  },
  {
    name: "leave",
    label: "When I leave, remember where I left off",
    detail: "a quiet note the morning brief reads back to you.",
    byDefault: false,
    text: `---
on: person_left
cooldown: 1h
model: haiku
timeout: 1m
tools:
  - read
  - edit: memory/left-off.md
---
The room is empty: the user just left. From the recent events and memory/recent.md, write
memory/left-off.md in at most three short lines: the time, what they were in the middle of,
and which chats were still working or waiting for them. Replace what was in the file.

Then reply with ok: false and say nothing: nobody is there to hear it.
`,
  },
];

/** A starter by its name. */
export function starterRoutine(name: string): StarterRoutine {
  const found = starterRoutines.find((starter) => starter.name === name);
  if (found === undefined) throw new Error(`no starter routine named ${name}`);
  return found;
}

/** Where a starter stands in the user's routines folder. */
export interface StarterState {
  starter: StarterRoutine;
  /** Its file is there and not paused. */
  on: boolean;
  /**
   * Its file still holds what setup wrote, now or before: setup may rewrite or remove it. A file
   * the user changed is only ever paused or resumed.
   */
  untouched: boolean;
  /** What the file holds; undefined when there is none. */
  text?: string;
}

/** What setup did to one starter's file. */
export type StarterChange = "added" | "updated" | "resumed" | "paused" | "removed";

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** Each starter as it stands in `folder`, the user's routines folder. */
export async function readStarters(folder: string): Promise<StarterState[]> {
  return Promise.all(
    starterRoutines.map(async (starter) => {
      const text = await readText(join(folder, `${starter.name}.md`));
      if (text === undefined) return { starter, on: false, untouched: false };
      const parsed = parseRoutine(starter.name, text);
      return {
        starter,
        // A file that doesn't parse is the user's to fix; it counts as on, so setup leaves it.
        on: !parsed.ok || parsed.routine.enabled,
        untouched: text === starter.text || (starter.former ?? []).includes(text),
        text,
      };
    }),
  );
}

/**
 * The starters to tick when setup asks: those that are on, or the default ones while the user
 * has no routines at all.
 */
export async function tickedStarters(folder: string): Promise<string[]> {
  const states = await readStarters(folder);
  const anyRoutine = (await readdir(folder).catch(() => [])).some(
    (file) => file.endsWith(".md") && !file.startsWith("."),
  );
  return states
    .filter(({ starter, on }) => (anyRoutine ? on : starter.byDefault))
    .map(({ starter }) => starter.name);
}

/**
 * The text with its front matter's `enabled` line set: `enabled: false` pauses the routine, and
 * no line at all is the default, on.
 */
export function withEnabled(text: string, on: boolean): string {
  const open = /^﻿?---\r?\n/.exec(text);
  const end = open === null ? -1 : text.search(/\r?\n---[ \t]*(?:\r?\n|$)/);
  if (open === null || end === -1) return text;
  const head = text.slice(open[0].length, end).replace(/^enabled:.*(?:\r?\n|$)/m, "");
  const front = on ? head : `${head.replace(/\r?\n?$/, "")}\nenabled: false`;
  return `${open[0]}${front.replace(/\r?\n$/, "")}${text.slice(end)}`;
}

/**
 * Makes the routines folder hold the `picked` starters and not the others: a picked one is
 * written, brought up to date or resumed, and one left out is removed when setup wrote it, or
 * paused when the user changed it. Resolves with what changed, by starter.
 */
export async function applyStarters(
  folder: string,
  picked: readonly string[],
): Promise<Map<StarterRoutine, StarterChange>> {
  const changes = new Map<StarterRoutine, StarterChange>();
  for (const { starter, on, untouched, text } of await readStarters(folder)) {
    const file = join(folder, `${starter.name}.md`);
    const wanted = picked.includes(starter.name);
    if (wanted && text === undefined) {
      await writeFile(file, starter.text);
      changes.set(starter, "added");
    } else if (wanted && untouched && text !== starter.text) {
      await writeFile(file, starter.text);
      changes.set(starter, "updated");
    } else if (wanted && !on && text !== undefined) {
      await writeFile(file, withEnabled(text, true));
      changes.set(starter, "resumed");
    } else if (!wanted && untouched) {
      await rm(file, { force: true });
      changes.set(starter, "removed");
    } else if (!wanted && on && text !== undefined) {
      await writeFile(file, withEnabled(text, false));
      changes.set(starter, "paused");
    }
  }
  return changes;
}
