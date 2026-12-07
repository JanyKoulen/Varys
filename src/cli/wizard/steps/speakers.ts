import { knownAtHome } from "../../../app/new-devices.js";
import { listed } from "../../../core/words.js";
import type { CastDevice } from "../../../sensors/cast-discovery.js";
import { castSpeakerDeviceId } from "../../../sensors/cast-speakers.js";
import { markSpeaker } from "../../../server/places.js";
import {
  parseAppConfig,
  readConfigFile,
  savePlaceChoice,
  saveSpeakerOwners,
} from "../../../setup/config.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";

// The speakers and TVs on the user's Wi-Fi, found while setup runs: setup shows them as part of
// how Varys speaks, asks which ones others use too and which one it talks through, and takes them
// all as the home's, so Varys never offers them later as new.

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
  // A TV the family watches isn't where Varys tells the user their own things.
  const tvs = devices.filter((device) => device.model === "TV");
  const answer = await p.multiSelect(
    "Which of these do others in your home use too? Varys talks there only when you're beside it or ask.",
    devices.map((device) => ({ value: device, label: shown(device) })),
    tvs,
  );
  const shared = answer === skipped ? tvs : answer;
  const config = parseAppConfig(await readConfigFile(deps.configPath));
  if (answer !== skipped) {
    const pool = devices.map((device) => ({ id: castSpeakerDeviceId(device), name: device.name }));
    let owners = config.speakerOwners;
    devices.forEach((device, index) => {
      const each = pool[index];
      if (each !== undefined) {
        owners = markSpeaker(owners, each, each.id, shared.includes(device), pool);
      }
    });
    await saveSpeakerOwners(deps.configPath, owners);
    if (shared.length > 0) p.done(`Shared: ${listed(shared.map((device) => device.name))}`);
  }
  const own = devices.filter((device) => !shared.includes(device));
  if (own.length === 0) return;
  const choices: Choice<CastDevice | undefined>[] = [
    { value: undefined, label: "This computer" },
    ...own.map((device) => ({ value: device, label: shown(device) })),
  ];
  const picked = await p.select("Where should Varys talk to you?", choices, 0);
  if (picked === skipped || picked === undefined) {
    p.note("Varys talks through this computer. Pick a speaker any time: varys use speaker");
    return;
  }
  const places = Object.keys(config.places);
  await savePlaceChoice(
    deps.configPath,
    places[0] ?? "home",
    "speaker",
    castSpeakerDeviceId(picked),
  );
  p.done(`Varys talks through ${picked.name}`);
}
