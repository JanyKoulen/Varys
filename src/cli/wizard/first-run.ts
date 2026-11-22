import { access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ControlClient } from "../../control/control-client.js";
import type { VarysPaths } from "../../core/paths.js";

/**
 * Lies in Varys's folder while the first setup hasn't reached its end, e.g. after Ctrl+C on its
 * first screen. config.json is made at the start, so alone it doesn't say setup was done.
 * install.sh looks for it by this name too.
 */
const unfinishedName = "setup-unfinished";

const there = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** Whether setup ran to its end on this computer: config.json is there, and no mark. */
export async function setUpBefore(paths: Pick<VarysPaths, "config" | "home">): Promise<boolean> {
  return (await there(paths.config)) && !(await there(join(paths.home, unfinishedName)));
}

/** Marks setup as begun but not finished; it stays so until {@link markSetupFinished}. */
export async function markSetupUnfinished(paths: Pick<VarysPaths, "home">): Promise<void> {
  await writeFile(join(paths.home, unfinishedName), "", { mode: 0o600 });
}

export async function markSetupFinished(paths: Pick<VarysPaths, "home">): Promise<void> {
  await rm(join(paths.home, unfinishedName), { force: true });
}

/**
 * Whether this computer hasn't been set up yet: setup never finished and no Varys is running.
 * Then `varys` alone runs the setup wizard instead of opening an empty live view.
 */
export async function isFirstRun(
  paths: Pick<VarysPaths, "config" | "home">,
  client: Pick<ControlClient, "sensors">,
): Promise<boolean> {
  if (await setUpBefore(paths)) return false;
  return client.sensors().then(
    () => false,
    () => true,
  );
}
