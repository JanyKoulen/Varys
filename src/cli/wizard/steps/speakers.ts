import { knownAtHome } from "../../../app/new-devices.js";
import { listed } from "../../../core/words.js";
import type { CastDevice } from "../../../sensors/cast-discovery.js";
import { castSpeakerDeviceId } from "../../../sensors/cast-speakers.js";
import { parseAppConfig, readConfigFile, savePlaceChoice } from "../../../setup/config.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";

// The speakers and TVs on the user's Wi-Fi, found while setup runs: setup shows them as part of
// how Varys speaks, asks which one it talks through, and takes them all as the home's, so Varys
// never offers them later as new.

export interface SpeakersDependencies {
  configPath: string;
  /** Where Varys keeps the devices it knows, e.g. ~/.varys/known-devices.json. */
  knownFile: string;
  /** Finds the Google and Chromecast speakers and TVs on the network. */
  find: () => Promise<CastDevice[]>;
}

/** "Hall speaker (Google Home Mini)", or the name alone when it doesn't say what it is. */
function shown(device: CastDevice): string {
  return device.model === undefined ? device.name : `${device.name} (${device.model})`;
}

export async function speakersStep(
  p: Prompter,
  deps: SpeakersDependencies,
  options: { ask: boolean },
): Promise<void> {
  const found = await p.wait("Looking for speakers and TVs on your Wi-Fi…", () =>
    deps.find().catch(() => []),
  );
  const devices = found === skipped ? [] : found;
  // None: Varys talks through this computer, as the voice step said.
  if (devices.length === 0) return;
  p.done(`On your Wi-Fi: ${listed(devices.map(shown))}`);
  await knownAtHome(
    deps.knownFile,
    devices.map((device) => ({ id: castSpeakerDeviceId(device), name: device.name })),
  ).catch(() => {
    // Not kept: Varys takes what it finds in its first minutes as the home's anyway.
  });
  if (!options.ask) return;
  const choices: Choice<CastDevice | undefined>[] = [
    { value: undefined, label: "This computer" },
    ...devices.map((device) => ({ value: device, label: shown(device) })),
  ];
  const picked = await p.select("Where should Varys talk to you?", choices, 0);
  if (picked === skipped || picked === undefined) {
    p.note("Varys talks through this computer. Pick a speaker any time: varys use speaker");
    return;
  }
  const places = Object.keys(parseAppConfig(await readConfigFile(deps.configPath)).places);
  await savePlaceChoice(
    deps.configPath,
    places[0] ?? "home",
    "speaker",
    castSpeakerDeviceId(picked),
  );
  p.done(`Varys talks through ${picked.name}`);
}
