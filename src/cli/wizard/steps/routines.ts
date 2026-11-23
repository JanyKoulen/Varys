import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ControlClient } from "../../../control/control-client.js";
import { errorMessage } from "../../../core/unknown.js";
import {
  applyStarters,
  readStarters,
  type StarterChange,
  starterRoutines,
  tickedStarters,
} from "../../../setup/starter-routines.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";

export interface RoutinesStepDependencies {
  /** The user's routines folder. */
  folder: string;
  /** The running Varys, whose own chat writes a routine from the user's words; unset if none. */
  client?: Pick<ControlClient, "typed">;
}

/** The choice under the starters for a routine in the user's own words. */
const own = "something else";

/** What a change to a starter's file looks like on screen. */
const changed: Record<StarterChange, string> = {
  added: "On",
  updated: "On",
  resumed: "On again",
  removed: "Off",
  paused: "Paused, as you had changed it",
};

/**
 * "What do you want Varys for?": a few starter routines in the user's words, each a file in their
 * routines folder, plus one of their own that Varys's chat writes with them. Esc keeps what is
 * there, and so does `ask: false`, as when the user keeps their setup: the routines are only
 * listed then. Resolves with the starters that are on and the routine it wrote, in the user's
 * words.
 */
export async function routinesStep(
  p: Prompter,
  deps: RoutinesStepDependencies,
  options: { step?: string; ask?: boolean } = {},
): Promise<string[]> {
  if (options.ask === false) return listRoutines(p, deps.folder, options.step);
  p.heading("What do you want Varys for?", options.step);
  p.say(
    "Each one is a routine: a short file in your routines folder you can read and change.",
    "quiet",
  );
  const ticked = await tickedStarters(deps.folder);
  const choices: Choice<string>[] = [
    ...starterRoutines.map(({ name, label, detail }) => ({ value: name, label, detail })),
    { value: own, label: "Something else", detail: "say it in your own words; Varys writes it." },
  ];
  const picked = await p.multiSelect("", choices, ticked);
  const starters = picked === skipped ? ticked : picked.filter((name) => name !== own);
  const changes = await applyStarters(deps.folder, starters);
  for (const [starter, change] of changes) {
    const line = `${changed[change]}: ${starter.label}`;
    if (change === "removed" || change === "paused") p.note(line);
    else p.done(line);
  }
  const on = starterRoutines
    .filter(({ name }) => starters.includes(name))
    .map(({ label }) => label);
  if (picked === skipped) p.note("Kept your routines as they were.");
  else if (changes.size === 0 && !picked.includes(own)) {
    // Nothing changed, as when the one ticked already was there from setup: say what is on.
    for (const label of on) p.done(`On: ${label}`);
    if (on.length === 0) p.note("No routines for now. `varys setup routines` offers these again.");
  }
  if (picked === skipped || !picked.includes(own)) return on;
  const yours = await ownRoutine(p, deps);
  return yours === undefined ? on : [...on, yours];
}

/** Shows the routines there are, without asking; resolves with the starters that are on. */
async function listRoutines(p: Prompter, folder: string, step?: string): Promise<string[]> {
  p.heading("Your routines", step);
  const starters = await readStarters(folder);
  const on = starters.filter((state) => state.on).map(({ starter }) => starter.label);
  for (const label of on) p.done(label);
  const theirs = [...(await routineFiles(folder)).keys()].filter(
    (file) => !starters.some(({ starter }) => file === `${starter.name}.md`),
  ).length;
  if (theirs > 0)
    p.done(theirs === 1 ? "One routine of your own" : `${theirs} routines of your own`);
  if (on.length === 0 && theirs === 0) p.note("None yet. `varys setup routines` offers some.");
  return on;
}

/** Turns with Varys's chat about one routine: the wish, and the answers to what it asks. */
const maxTurns = 4;

/** Whether Varys's answer asks the user something, e.g. "Which list do you mean?". */
const asks = (answer: string) => /\?["')]?(?:\s|$)/.test(answer);

/** Each routine file in the folder, with when it last changed. */
async function routineFiles(folder: string): Promise<Map<string, number>> {
  const files = (await readdir(folder).catch(() => [])).filter(
    (file) => file.endsWith(".md") && !file.startsWith("."),
  );
  const times = await Promise.all(
    files.map(async (file) => (await stat(join(folder, file)).catch(() => undefined))?.mtimeMs),
  );
  return new Map(files.map((file, index) => [file, times[index] ?? 0]));
}

/**
 * Has Varys's own chat write a routine from the user's words, answering what it asks on the way;
 * resolves with the wish once a routine file was written or changed.
 */
async function ownRoutine(
  p: Prompter,
  { folder, client }: RoutinesStepDependencies,
): Promise<string | undefined> {
  const later = 'Any time, say "Hey Varys, make me a routine that…" and it writes one with you.';
  if (client === undefined) {
    p.note(later);
    return undefined;
  }
  const wish = await p.text("What should Varys do, and when?");
  if (wish === skipped || wish.trim() === "") {
    p.note(later);
    return undefined;
  }
  const before = await routineFiles(folder);
  const written = async () => {
    const after = await routineFiles(folder);
    return [...after].some(([file, changed]) => before.get(file) !== changed);
  };
  let words = `Make me a routine: ${wish.trim()}`;
  for (let turn = 1; ; turn += 1) {
    const answer = await p.wait("Varys is writing your routine", (signal) =>
      client
        .typed({ text: words.slice(0, 4000) }, signal)
        .catch((error: unknown) => new Error(errorMessage(error))),
    );
    if (answer === skipped) {
      p.note(`Stopped. ${later}`);
      return undefined;
    }
    if (answer instanceof Error || answer.trim() === "") {
      p.problem(
        `Varys couldn't write it${answer instanceof Error ? `: ${answer.message}` : "."}`,
        later,
      );
      return undefined;
    }
    // Written: anything more it offers, such as another time, is for later, out loud.
    if ((await written()) || !asks(answer) || turn === maxTurns) {
      p.done(answer.trim());
      return wish.trim();
    }
    // Varys needs to know more first, e.g. which list: the user answers, and it goes on.
    p.say(answer.trim(), "ink");
    const reply = await p.text("Your answer:");
    if (reply === skipped || reply.trim() === "") {
      p.note("Left it there. Varys's chat today has the rest, to go on out loud any time.");
      return undefined;
    }
    words = reply.trim();
  }
}
