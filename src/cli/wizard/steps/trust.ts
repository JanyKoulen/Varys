import type { TrustOutcome, TrustState } from "../../../setup/trust.js";
import { type Prompter, skipped } from "../prompts.js";

export interface TrustStepDependencies {
  /** Whether this computer trusts Varys's certificate. */
  state: () => Promise<TrustState>;
  /** Has it trust it; the computer asks the user in a dialog of its own. */
  trust: () => Promise<TrustOutcome>;
  platform: NodeJS.Platform;
}

const later = "`varys trust` does it any time, and shows how on a phone.";

/** What setup asks on each system where it can trust the certificate itself. */
const QUESTIONS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Press Enter to trust it (the Mac asks for your password), or Esc to skip.",
  win32: "Press Enter to trust it (Windows asks to confirm), or Esc to skip.",
  linux: "Press Enter to trust it in Chrome on this computer, or Esc to skip.",
};

/**
 * Asks once whether this computer may trust Varys's certificate, so its pages open with no "not
 * secure" warning. Part of the camera step: it has no heading of its own, and says nothing when
 * the computer already trusts it or can't be asked.
 */
export async function trustStep(p: Prompter, deps: TrustStepDependencies): Promise<void> {
  const question = QUESTIONS[deps.platform];
  if (question === undefined) return;
  // On Linux "unknown" means there's no browser certificate store to put it in.
  if ((await deps.state().catch(() => "unknown" as const)) !== "not trusted") return;
  const mac = deps.platform === "darwin";
  p.say(
    `Browsers call Varys's pages "not secure" until ${mac ? "this Mac" : "this computer"} trusts its certificate. It only vouches for this computer and your home network.`,
  );
  if (!(await p.enter(question))) {
    p.note(later);
    return;
  }
  const outcome = await p.wait("Waiting for you to confirm…", () => deps.trust());
  if (outcome === skipped) p.note(later);
  else if (outcome.ok) p.done(outcome.message);
  else p.problem(outcome.message, later);
}
