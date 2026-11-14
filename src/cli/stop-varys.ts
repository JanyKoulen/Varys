import type { ChildProcess } from "node:child_process";
import type { ControlClient } from "../control/control-client.js";

/**
 * Stops a `varys start` this process started, as Ctrl+C would. It is asked over the control
 * endpoint first: on Windows a signal ends it on the spot, before it stops what it started and
 * saves its files. A signal is the fallback, e.g. while it is still starting.
 */
export async function stopStartedVarys(
  child: ChildProcess,
  client: Pick<ControlClient, "stop">,
): Promise<void> {
  try {
    await client.stop();
  } catch {
    child.kill("SIGINT");
  }
}
