import type { ChildProcess } from "node:child_process";
import { type ControlClient, NotRunningError } from "../control/control-client.js";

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

/** What became of `varys stop`: stopped, wasn't running, or still stopping after the wait. */
export type StopOutcome = "stopped" | "not running" | "stopping";

/**
 * Asks the running Varys to stop, as Ctrl+C where it runs does, and waits until it has, so a
 * `varys start` right after doesn't find it still running. Rejects when Varys refuses.
 */
export async function stopRunningVarys(
  client: Pick<ControlClient, "stop" | "sensors">,
  { waitMs = 20_000, checkMs = 200 }: { waitMs?: number; checkMs?: number } = {},
): Promise<StopOutcome> {
  try {
    await client.stop();
  } catch (error) {
    if (error instanceof NotRunningError) return "not running";
    throw error;
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (!(await answers(client))) return "stopped";
    await new Promise((resolve) => setTimeout(resolve, checkMs));
  }
  return (await answers(client)) ? "stopping" : "stopped";
}

/** Whether a Varys still answers; one that is shutting down may answer slowly or not at all. */
function answers(client: Pick<ControlClient, "sensors">): Promise<boolean> {
  return client.sensors().then(
    () => true,
    (error: unknown) => !(error instanceof NotRunningError),
  );
}
