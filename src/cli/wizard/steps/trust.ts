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

/**
 * Asks once whether this computer may trust Varys's certificate, so its pages open with no "not
 * secure" warning. Part of the camera step: it has no heading of its own, and says nothing when
 * the computer already trusts it or can't be asked.
 */
export async function trustStep(p: Prompter, deps: TrustStepDependencies): Promise<void> {
  if (deps.platform !== "darwin" && deps.platform !== "win32") return;
  if ((await deps.state().catch(() => "unknown" as const)) !== "not trusted") return;
  const mac = deps.platform === "darwin";
  p.say(
    `Browsers call Varys's pages "not secure" until ${mac ? "this Mac" : "this computer"} trusts its certificate. It only vouches for this computer and your home network.`,
  );
  const question = mac
    ? "Press Enter to trust it (the Mac asks for your password), or Esc to skip."
    : "Press Enter to trust it (Windows asks to confirm), or Esc to skip.";
  if (!(await p.enter(question))) {
    p.note(later);
    return;
  }
  const outcome = await p.wait("Waiting for you to confirm…", () => deps.trust());
  if (outcome === skipped) p.note(later);
  else if (outcome.ok) p.done(outcome.message);
  else p.problem(outcome.message, later);
}
