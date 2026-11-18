import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Prompter, type Skipped, skipped } from "../../../../src/cli/wizard/prompts.js";
import { getToKnowYouStep } from "../../../../src/cli/wizard/steps/get-to-know-you.js";
import type { ViewState } from "../../../../src/control/control-protocol.js";

/** Types `typed` in order when asked, and keeps what the step shows. */
function prompter(typed: (string | Skipped)[] = []) {
  const shown: string[] = [];
  const p: Prompter = {
    paint: (text) => text,
    say: (text) => shown.push(text),
    done: (text) => shown.push(`✓ ${text}`),
    problem: (text) => shown.push(`! ${text}`),
    note: (text) => shown.push(`- ${text}`),
    intro: () => {},
    outro: () => {},
    heading: (text, step) => shown.push(`# ${text} (${step})`),
    select: async () => skipped,
    multiSelect: async () => skipped,
    toggles: async () => {},
    secret: async () => skipped,
    text: async (question) => {
      shown.push(`? ${question}`);
      return typed.shift() ?? skipped;
    },
    enter: async () => false,
    wait: async (text, task) => {
      shown.push(`… ${text}`);
      return task(new AbortController().signal);
    },
    progress: () => ({ update: () => {}, end: () => {} }),
    close: () => {},
  };
  return { p, shown };
}

/** A running Varys with its microphone on, whose user answers out loud as `heard` says. */
function listening(heard: string[]) {
  const asked: { question: string; exact?: boolean }[] = [];
  const client = {
    watch: (onState: (state: ViewState) => void, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve());
        if (signal.aborted) resolve();
        const places = [{ devices: { microphone: { on: true } } }];
        onState({ levels: [0.2], places } as unknown as ViewState);
      }),
    ask: async (request: { question: string; exact?: boolean }) => {
      asked.push(request);
      return heard.shift() ?? "";
    },
  };
  return { client, asked };
}

describe("getting to know the user", () => {
  let folder: string;
  let profileFile: string;
  const step = { step: "step 10 of 10" };
  const now = () => new Date(2026, 10, 18, 23, 40);

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-know-you-"));
    profileFile = join(folder, "profile.md");
    await writeFile(profileFile, "");
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("asks three questions out loud and starts the profile from the answers", async () => {
    const varys = listening([
      "I'm a developer, building Varys",
      "when I'm on a call",
      "my partner Sam, most evenings",
    ]);
    const { p, shown } = prompter();
    await getToKnowYouStep(p, { profileFile, client: varys.client, name: "User One", now }, step);
    expect(varys.asked.map(({ question }) => question)).toEqual([
      "What do you do, and what are you working on these days?",
      "When should I stay quiet, or speak only if it can't wait?",
      "Who else is often around, at home or at work?",
    ]);
    // Read word for word, not rephrased.
    expect(varys.asked.every(({ exact }) => exact === true)).toBe(true);
    expect(shown[0]).toBe("# Getting to know you (step 10 of 10)");
    expect(shown).toContain("✓ Quiet: when I'm on a call");
    expect(await readFile(profileFile, "utf8")).toBe(
      [
        "Name: User One.",
        "Work: (Nov 2026) I'm a developer, building Varys.",
        "Quiet: When I'm on a call.",
        "Around: My partner Sam, most evenings.",
        "",
      ].join("\n"),
    );
  });

  it("types a question Varys didn't hear an answer to", async () => {
    const varys = listening(["I make music", ""]);
    const { p, shown } = prompter(["after 10 at night", skipped]);
    await getToKnowYouStep(p, { profileFile, client: varys.client, now }, step);
    expect(shown).toContain("? When should I stay quiet, or speak only if it can't wait?");
    expect(await readFile(profileFile, "utf8")).toBe(
      "Work: (Nov 2026) I make music.\nQuiet: After 10 at night.\n",
    );
  });

  it("types the questions when Varys isn't running, and Esc at the first skips the rest", async () => {
    const { p, shown } = prompter([skipped]);
    await getToKnowYouStep(p, { profileFile, now }, step);
    expect(shown.filter((line) => line.startsWith("?"))).toEqual([
      "? What do you do, and what are you working on these days?",
    ]);
    expect(shown.at(-1)).toBe("- Skipped. Varys learns about you as you talk with it.");
    expect(await readFile(profileFile, "utf8")).toBe("");
  });

  it("happens once: a profile with something in it is kept, and Keep asks nothing", async () => {
    const { p, shown } = prompter(["anything"]);
    await getToKnowYouStep(p, { profileFile, now }, { ...step, ask: false });
    expect(shown.at(-1)).toBe("- Varys learns about you as you talk with it.");

    await writeFile(profileFile, "- Likes tea\n");
    const again = prompter(["anything"]);
    await getToKnowYouStep(again.p, { profileFile, now }, step);
    expect(again.shown).toEqual([
      "# Getting to know you (step 10 of 10)",
      "✓ Varys already has its profile of you, and keeps it up to date as you talk",
    ]);
    expect(await readFile(profileFile, "utf8")).toBe("- Likes tea\n");
  });
});
