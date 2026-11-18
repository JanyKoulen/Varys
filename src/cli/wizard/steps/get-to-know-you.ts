import type { ControlClient } from "../../../control/control-client.js";
import { type ProfileFact, readProfile, startProfile } from "../../../memory/profile.js";
import { type Prompter, skipped } from "../prompts.js";
import { levelBar, microphoneOn, waitForState } from "../varys-state.js";

export interface GetToKnowYouDependencies {
  /** Varys's profile of the user, memory/profile.md. */
  profileFile: string;
  /** The running Varys, which asks the questions out loud; unset, they are typed. */
  client?: Pick<ControlClient, "ask" | "watch">;
  /** What Varys calls the user, the profile's first line. */
  name?: string;
  now?: () => Date;
}

/** What Varys asks, in its own voice, and the profile line each answer becomes. */
const questions = [
  { label: "Work", ask: "What do you do, and what are you working on these days?", dated: true },
  { label: "Quiet", ask: "When should I stay quiet, or speak only if it can't wait?" },
  { label: "Around", ask: "Who else is often around, at home or at work?" },
] as const;

/** How long Varys listens for each answer before the question is typed instead. */
const answerMs = 30_000;

/**
 * Getting to know the user, once: three short questions Varys asks out loud (typed when it can't
 * hear them), whose answers start its profile of them. A profile that already says something is
 * kept, so this happens on the first setup only. Esc skips a question, and at the first one the
 * whole step; `ask: false`, as when the user keeps their setup, skips it too.
 */
export async function getToKnowYouStep(
  p: Prompter,
  deps: GetToKnowYouDependencies,
  options: { step?: string; ask?: boolean } = {},
): Promise<void> {
  p.heading("Getting to know you", options.step);
  if ((await readProfile(deps.profileFile)) !== "") {
    p.done("Varys already has its profile of you, and keeps it up to date as you talk");
    return;
  }
  if (options.ask === false) {
    p.note("Varys learns about you as you talk with it.");
    return;
  }
  const client = (await hears(deps.client)) ? deps.client : undefined;
  p.say(
    client === undefined
      ? "Three quick questions, so Varys knows when to speak and who's who. Esc skips."
      : "Three quick questions, out loud: Varys asks, you answer. Esc types an answer instead.",
    "quiet",
  );
  const facts: ProfileFact[] = [];
  const at = (deps.now ?? (() => new Date()))();
  for (const [index, question] of questions.entries()) {
    const said = client === undefined ? "" : await askAloud(p, client, question.ask);
    const answer = said !== "" ? said : await p.text(question.ask);
    // Esc at the first question: the user would rather not, so the rest isn't asked either.
    if (answer === skipped && index === 0) {
      p.note("Skipped. Varys learns about you as you talk with it.");
      return;
    }
    if (answer === skipped || answer.trim() === "") continue;
    p.done(`${question.label}: ${answer.trim()}`);
    facts.push({
      label: question.label,
      text: answer,
      ...("dated" in question ? { dated: at } : {}),
    });
  }
  if (await startProfile(deps.profileFile, deps.name, facts)) {
    p.done("Saved as Varys's profile of you; it keeps it up to date as you talk");
  } else {
    p.note("Nothing to save. Varys learns about you as you talk with it.");
  }
}

/** Whether Varys runs and a microphone is on, so it can ask out loud. */
async function hears(client: GetToKnowYouDependencies["client"]): Promise<boolean> {
  if (client === undefined) return false;
  const state = await waitForState(client, microphoneOn, AbortSignal.timeout(3_000)).catch(
    () => undefined,
  );
  return state !== undefined;
}

/** Varys asks out loud, with the microphone's level shown; "" when nothing was heard. */
async function askAloud(
  p: Prompter,
  client: NonNullable<GetToKnowYouDependencies["client"]>,
  question: string,
): Promise<string> {
  let level = 0;
  const answer = await p.wait(
    question,
    async (signal) => {
      const levels = new AbortController();
      void waitForState(
        client,
        () => false,
        AbortSignal.any([signal, levels.signal]),
        (state) => {
          level = state.levels.at(-1) ?? 0;
        },
      ).catch(() => {});
      try {
        return await client.ask({ question, exact: true, timeoutMs: answerMs }, signal);
      } catch {
        return "";
      } finally {
        levels.abort();
      }
    },
    () => levelBar(p.paint, level),
  );
  return answer === skipped ? "" : answer.trim();
}
