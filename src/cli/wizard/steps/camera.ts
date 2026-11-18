import type { ControlClient } from "../../../control/control-client.js";
import { type Prompter, skipped } from "../prompts.js";
import { cameraOn, waitForState } from "../varys-state.js";

export interface CameraStepDependencies {
  client: Pick<ControlClient, "watch">;
  /** Opens a page in the user's browser. */
  openUrl: (url: string) => Promise<void>;
}

const later = "No camera for now. Open the console any time to add it.";

/**
 * The camera: the one thing that needs the browser, unless the console tab already brought it.
 * `consoleUrl` is the running Varys's console page; without it, there is nowhere to allow it.
 */
export async function cameraStep(
  p: Prompter,
  deps: CameraStepDependencies,
  options: { step?: string; consoleUrl?: string | undefined },
): Promise<void> {
  const { client } = deps;
  p.heading("Camera", options.step);
  const now = await waitForState(client, () => true, AbortSignal.timeout(3_000)).catch(
    () => undefined,
  );
  if (now !== undefined && cameraOn(now)) {
    p.done("A camera is already on");
    return;
  }
  if (options.consoleUrl === undefined) {
    p.note(later);
    return;
  }
  p.say(
    "Varys sees you through this computer's camera, from a browser tab: the one step a terminal can't do.",
  );
  if (!(await p.enter("Press Enter to open the camera page, or Esc to skip."))) {
    p.note(later);
    return;
  }
  const page = `${options.consoleUrl}#setup`;
  await deps.openUrl(page).catch(() => undefined);
  p.say(`If it didn't open, go to ${page}`, "quiet");
  const camera = await p.wait("Click Allow camera on the page…", (signal) =>
    waitForState(client, cameraOn, signal),
  );
  if (camera === skipped) p.note(later);
  else p.done("Camera connected. Keep that tab open so Varys can see you.");
}
