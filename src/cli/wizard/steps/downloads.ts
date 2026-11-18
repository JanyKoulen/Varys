import { errorMessage } from "../../../core/unknown.js";
import type { ModelInstaller } from "../../../setup/models.js";
import type { Prompter } from "../prompts.js";

/** A download that didn't finish, and why. */
export interface FailedDownload {
  installer: ModelInstaller;
  reason: string;
}

/**
 * Downloads models one after another in the background, keeping count for a progress bar, until
 * `signal` aborts.
 */
export function downloads(say: Prompter, signal: AbortSignal) {
  const queued: ModelInstaller[] = [];
  let failed: FailedDownload[] = [];
  let total = 0;
  let finished = 0;
  let current = 0;
  let onProgress = () => {};
  let running: Promise<void> = Promise.resolve();
  const run = (installer: ModelInstaller) => {
    total += installer.bytes;
    running = running.then(async () => {
      try {
        if (!(await installer.installed())) {
          await installer.install((received) => {
            current = received;
            onProgress();
          }, signal);
        }
      } catch (error) {
        failed.push({ installer, reason: errorMessage(error) });
      }
      current = 0;
      finished += installer.bytes;
      onProgress();
    });
  };
  return {
    add(installers: ModelInstaller[]) {
      for (const installer of installers) {
        if (queued.some((known) => known.label === installer.label)) continue;
        queued.push(installer);
        run(installer);
      }
    },
    /** Downloads again what didn't finish. */
    retry() {
      const again = failed;
      failed = [];
      total = 0;
      finished = 0;
      for (const { installer } of again) run(installer);
    },
    /** Shows a progress bar until every download is done; resolves with what failed. */
    async wait(label: string): Promise<FailedDownload[]> {
      if (finished < total) {
        const bar = say.progress(label);
        onProgress = () => bar.update(Math.min(total, finished + current), total);
        onProgress();
        await running;
        if (failed.length === 0) {
          bar.end(`Downloaded what hears and sees you (${Math.round(total / 1e6)} MB)`);
        } else {
          bar.end("Some downloads didn't finish", false);
        }
      } else {
        await running;
      }
      return failed;
    },
  };
}

export type Downloads = ReturnType<typeof downloads>;

/**
 * Waits for the downloads with a progress bar, then tries again what didn't finish while the
 * user wants. Resolves with what is still missing, which the check after it shows with its fix.
 */
export async function finishDownloads(p: Prompter, download: Downloads): Promise<FailedDownload[]> {
  let failures = await download.wait("Downloading what hears and sees you");
  while (failures.length > 0) {
    showFailures(p, failures);
    if (!(await p.enter("Press Enter to try again, or Esc to go on without them."))) break;
    download.retry();
    failures = await download.wait("Downloading again");
  }
  return failures;
}

/** "wake word (wake-word)" → "wake word". */
export const modelName = (installer: ModelInstaller) => installer.label.replace(/ \(.*\)$/, "");

/** Says which downloads failed and why, grouped by reason: usually one for all. */
function showFailures(p: Prompter, failures: FailedDownload[]): void {
  const reasons = new Map<string, string[]>();
  for (const { installer, reason } of failures) {
    reasons.set(reason, [...(reasons.get(reason) ?? []), modelName(installer)]);
  }
  for (const [reason, names] of reasons) {
    const end = /[.?!]$/.test(reason) ? "" : ".";
    const unique = [...new Set(names)];
    const listed =
      unique.length === 1
        ? unique.join("")
        : `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`;
    p.problem(`Couldn't download the ${listed}: ${reason}${end}`);
  }
}
