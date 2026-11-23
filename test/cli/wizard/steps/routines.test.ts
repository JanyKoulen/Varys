import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Prompter, type Skipped, skipped } from "../../../../src/cli/wizard/prompts.js";
import { routinesStep } from "../../../../src/cli/wizard/steps/routines.js";
import { starterRoutine } from "../../../../src/setup/starter-routines.js";

/** Answers the tick list and the question after it, and keeps what the step shows. */
function prompter(
  picks: string[] | Skipped,
  wish: string | Skipped | (string | Skipped)[] = skipped,
  esc = false,
) {
  const typed: (string | Skipped)[] = Array.isArray(wish) ? [...wish] : [wish];
  const shown: string[] = [];
  let ticked: unknown[] | undefined;
  const p: Prompter = {
    paint: (text) => text,
    say: (text) => shown.push(text),
    done: (text) => shown.push(`✓ ${text}`),
    problem: (text, fix) => shown.push(`! ${text}${fix === undefined ? "" : ` / ${fix}`}`),
    note: (text) => shown.push(`- ${text}`),
    intro: () => {},
    outro: () => {},
    heading: (text, step) => shown.push(`# ${text} (${step})`),
    select: async () => skipped,
    multiSelect: async (_question, choices, given) => {
      shown.push(choices.map((choice) => choice.label).join(" / "));
      ticked = given;
      return picks as never;
    },
    toggles: async () => {},
    secret: async () => skipped,
    text: async (question) => {
      shown.push(`? ${question}`);
      return typed.shift() ?? skipped;
    },
    enter: async () => false,
    wait: async (text, task) => {
      shown.push(`… ${text}`);
      return esc ? skipped : task(new AbortController().signal);
    },
    progress: () => ({ update: () => {}, end: () => {} }),
    close: () => {},
  };
  return { p, shown, ticked: () => ticked };
}

describe("the routines step", () => {
  let folder: string;
  const step = { step: "step 8 of 8" };

  beforeEach(async () => {
    folder = join(await mkdtemp(join(tmpdir(), "varys-routines-step-")), "routines");
    await mkdir(folder);
  });

  afterEach(async () => {
    await rm(join(folder, ".."), { recursive: true, force: true });
  });

  it("offers the starters and something else, with the default ticked on a first setup", async () => {
    const { p, shown, ticked } = prompter(["agent-done", "walk-in"]);
    const on = await routinesStep(p, { folder }, step);
    expect(shown[0]).toBe("# What do you want Varys for? (step 8 of 8)");
    expect(shown).toContain(
      "Tell me when an agent finishes or needs me / Greet me when I sit down / Every 30 minutes, tell me about new email that matters / A short morning brief at 8:30 on weekdays / When I leave, remember where I left off / Something else",
    );
    expect(ticked()).toEqual(["agent-done"]);
    expect(shown).toContain("✓ On: Greet me when I sit down");
    expect(on).toEqual(["Tell me when an agent finishes or needs me", "Greet me when I sit down"]);
    expect((await readdir(folder)).sort()).toEqual(["agent-done.md", "walk-in.md"]);
  });

  it("says what is on when the ticked ones were already there, as on a first setup", async () => {
    await writeFile(join(folder, "agent-done.md"), starterRoutine("agent-done").text);
    const { p, shown } = prompter(["agent-done"]);
    expect(await routinesStep(p, { folder }, step)).toEqual([
      "Tell me when an agent finishes or needs me",
    ]);
    expect(shown).toContain("✓ On: Tell me when an agent finishes or needs me");
    expect(shown.join("\n")).not.toContain("as they were");
  });

  it("says when no routine is on", async () => {
    const { p, shown } = prompter([]);
    expect(await routinesStep(p, { folder }, step)).toEqual([]);
    expect(shown).toContain("- No routines for now. `varys setup routines` offers these again.");
  });

  it("turns off what the user unticks, pausing a routine they changed", async () => {
    await writeFile(join(folder, "agent-done.md"), starterRoutine("agent-done").text);
    await writeFile(join(folder, "email.md"), `${starterRoutine("email").text}\nOnly from Sam.\n`);
    const { p, shown, ticked } = prompter([]);
    expect(await routinesStep(p, { folder }, step)).toEqual([]);
    expect(ticked()).toEqual(["agent-done", "email"]);
    expect(shown).toContain("- Off: Tell me when an agent finishes or needs me");
    expect(shown).toContain(
      "- Paused, as you had changed it: Every 30 minutes, tell me about new email that matters",
    );
    expect(await readdir(folder)).toEqual(["email.md"]);
  });

  it("only lists the routines when the user keeps their setup", async () => {
    await writeFile(join(folder, "walk-in.md"), starterRoutine("walk-in").text);
    await writeFile(join(folder, "mine.md"), "---\non: person_left\n---\nBye.\n");
    const { p, shown } = prompter(["email"]);
    expect(await routinesStep(p, { folder }, { step: "step 9 of 9", ask: false })).toEqual([
      "Greet me when I sit down",
    ]);
    expect(shown).toEqual([
      "# Your routines (step 9 of 9)",
      "✓ Greet me when I sit down",
      "✓ One routine of your own",
    ]);

    const none = prompter([]);
    await rm(join(folder, "walk-in.md"));
    await rm(join(folder, "mine.md"));
    await routinesStep(none.p, { folder }, { ask: false });
    expect(none.shown.at(-1)).toBe("- None yet. `varys setup routines` offers some.");
  });

  it("keeps the routines as they are on Esc", async () => {
    await writeFile(join(folder, "mine.md"), "---\non: person_left\n---\nBye.\n");
    const { p, shown } = prompter(skipped);
    expect(await routinesStep(p, { folder }, step)).toEqual([]);
    expect(shown).toContain("- Kept your routines as they were.");
    expect(await readdir(folder)).toEqual(["mine.md"]);
  });

  it("has Varys's own chat write a routine from the user's words", async () => {
    const typed: string[] = [];
    const client = {
      typed: async ({ text }: { text: string }) => {
        typed.push(text);
        await writeFile(
          join(folder, "evening-list.md"),
          '---\non: schedule\nat: "18:00"\n---\nList.\n',
        );
        return "Done: every evening at six, I'll tell you what's left on your list. Want another time?";
      },
    };
    const { p, shown } = prompter(
      ["something else"],
      " every evening at 6, what's left on my list ",
    );
    const on = await routinesStep(p, { folder, client }, step);
    expect(typed).toEqual(["Make me a routine: every evening at 6, what's left on my list"]);
    expect(shown).toContain("? What should Varys do, and when?");
    // It wrote the routine, so what it offers on top waits for later, out loud.
    expect(shown).toContain(
      "✓ Done: every evening at six, I'll tell you what's left on your list. Want another time?",
    );
    expect(shown).not.toContain("? Your answer:");
    expect(on).toEqual(["every evening at 6, what's left on my list"]);
    expect(await readdir(folder)).toEqual(["evening-list.md"]);
  });

  it("answers what Varys asks on the way, until it has written the routine", async () => {
    const typed: string[] = [];
    const answers = [
      "Happy to set that up. Which list do you mean? I don't see a to-do list here yet.",
      "Done: every evening at six, I'll read you what's open in your notes list.",
    ];
    const client = {
      typed: async ({ text }: { text: string }) => {
        typed.push(text);
        return answers.shift() ?? "";
      },
    };
    const { p, shown } = prompter(
      ["something else"],
      ["every evening at 6, what's left on my list", "the one in my notes"],
    );
    await routinesStep(p, { folder, client }, step);
    expect(typed).toEqual([
      "Make me a routine: every evening at 6, what's left on my list",
      "the one in my notes",
    ]);
    expect(shown).toContain(
      "Happy to set that up. Which list do you mean? I don't see a to-do list here yet.",
    );
    expect(shown).toContain("? Your answer:");
    expect(shown.at(-1)).toBe(
      "✓ Done: every evening at six, I'll read you what's open in your notes list.",
    );
  });

  it("leaves it with Varys's chat when the user doesn't answer its question", async () => {
    const client = { typed: async () => "Which list do you mean?" };
    const { p, shown } = prompter(["something else"], ["what's left on my list", skipped]);
    expect(await routinesStep(p, { folder, client }, step)).toEqual([]);
    expect(shown.at(-1)).toBe(
      "- Left it there. Varys's chat today has the rest, to go on out loud any time.",
    );
  });

  it("says how to ask for one later when Varys isn't running, the user skips or it fails", async () => {
    const later = 'Any time, say "Hey Varys, make me a routine that…" and it writes one with you.';
    const notRunning = prompter(["something else"], "lights off at 11");
    expect(await routinesStep(notRunning.p, { folder }, step)).toEqual([]);
    expect(notRunning.shown).toContain(`- ${later}`);
    expect(notRunning.shown).not.toContain("? What should Varys do, and when?");

    const client = {
      typed: async (): Promise<string> => {
        throw new Error("Varys has no agent of its own to answer in.");
      },
    };
    const noWish = prompter(["something else"]);
    await routinesStep(noWish.p, { folder, client }, step);
    expect(noWish.shown).toContain(`- ${later}`);

    const failing = prompter(["something else"], "lights off at 11");
    await routinesStep(failing.p, { folder, client }, step);
    expect(failing.shown).toContain(
      `! Varys couldn't write it: Varys has no agent of its own to answer in. / ${later}`,
    );

    const stopped = prompter(["something else"], "lights off at 11", true);
    await routinesStep(stopped.p, { folder, client }, step);
    expect(stopped.shown).toContain(`- Stopped. ${later}`);
  });
});
