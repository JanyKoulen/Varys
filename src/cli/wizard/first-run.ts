import { access } from "node:fs/promises";
import type { ControlClient } from "../../control/control-client.js";
import type { VarysPaths } from "../../core/paths.js";

/**
 * Whether this computer hasn't been set up yet: no config.json and no Varys running. Then
 * `varys` alone runs the setup wizard instead of opening an empty live view.
 */
export async function isFirstRun(
  paths: Pick<VarysPaths, "config">,
  client: Pick<ControlClient, "sensors">,
): Promise<boolean> {
  const configured = await access(paths.config).then(
    () => true,
    () => false,
  );
  if (configured) return false;
  return client.sensors().then(
    () => false,
    () => true,
  );
}
