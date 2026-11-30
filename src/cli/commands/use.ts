import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ControlClient, NotRunningError } from "../../control/control-client.js";
import { defined } from "../../core/defined.js";
import type { Output } from "../../core/output.js";
import type { VarysPaths } from "../../core/paths.js";
import { errorMessage } from "../../core/unknown.js";
import { castSpeakerDeviceId } from "../../sensors/cast-speakers.js";
import { COMPUTER_AUDIO_DEVICE_ID, COMPUTER_AUDIO_NAME } from "../../sensors/computer-audio.js";
import { listAddedDevices } from "../../sensors/device-kinds.js";
import { MAC_AUDIO_DEVICE_ID, MAC_AUDIO_NAME } from "../../sensors/mac-audio.js";
import { COMPUTER_DEVICE_ID } from "../../sensors/protocol.js";
import { openDeviceStore } from "../../server/devices.js";
import { findChoice, type PoolDevice, parseRole, type Role, roles } from "../../server/places.js";
import {
  type AppConfig,
  parseAppConfig,
  readConfigFile,
  savePlaceChoice,
} from "../../setup/config.js";

import type { Command } from "../command.js";

const useUsage =
  "Usage: varys use [<mic|camera|speaker> <device|auto>] [--place <place>], e.g. varys use camera phone";

interface UseContext {
  output: Output;
  paths: VarysPaths;
  client: ControlClient;
}

const roleNames: Record<Role, string> = {
  microphone: "Microphone",
  camera: "Camera",
  speaker: "Speaker",
};

async function printPlaces({ output, paths, client }: UseContext): Promise<number> {
  try {
    const places = await client.places();
    for (const place of places) {
      if (places.length > 1) output.out(`${place.id}:`);
      for (const role of roles) {
        const chosen = place.chosen[role];
        const using = place.using[role];
        const now = using === undefined ? "none on" : `using ${using.name}`;
        const picked =
          using !== undefined &&
          (using.id === chosen || using.name.toLowerCase() === chosen?.toLowerCase());
        const line =
          chosen === undefined
            ? `automatic (${now})`
            : picked
              ? chosen
              : `${chosen}, not on (${now})`;
        // What else could take the role now, so the user sees what there is to pick.
        const others = place.options[role]
          .filter((device) => device.id !== using?.id)
          .map((device) => device.name);
        const also = others.length === 0 ? "" : ` · also on: ${others.join(", ")}`;
        output.out(`${places.length > 1 ? "  " : ""}${roleNames[role]}: ${line}${also}`);
      }
    }
    return 0;
  } catch (error) {
    if (!(error instanceof NotRunningError)) throw error;
  }
  // Not running: what config.json picks, without what is connected.
  const config = parseAppConfig(await readConfigFile(paths.config));
  const known = await configDevices(config, paths);
  // A pick kept by its id, such as a Cast speaker's, is shown by its name.
  const shown = (ref: string) => known.find((device) => device.id === ref)?.name ?? ref;
  const several = Object.keys(config.places).length > 1;
  for (const [id, place] of Object.entries(config.places)) {
    if (several) output.out(`${id}:`);
    for (const role of roles) {
      const ref = place[role];
      output.out(
        `${several ? "  " : ""}${roleNames[role]}: ${ref === undefined ? "automatic" : shown(ref)}`,
      );
    }
  }
  output.out("(Varys isn't running, so this shows only what config.json picks.)");
  return 0;
}

/** The devices Varys knows without running: paired, added and listed in config.json. */
async function configDevices(config: AppConfig, paths: VarysPaths): Promise<PoolDevice[]> {
  const store = await openDeviceStore(join(paths.home, "devices.json"));
  return [
    ...(config.macAudio && process.platform === "darwin"
      ? [{ id: MAC_AUDIO_DEVICE_ID, name: MAC_AUDIO_NAME }]
      : []),
    ...(config.computerAudio !== undefined &&
    (process.platform === "linux" || process.platform === "win32")
      ? [{ id: COMPUTER_AUDIO_DEVICE_ID, name: COMPUTER_AUDIO_NAME }]
      : []),
    { id: COMPUTER_DEVICE_ID, name: "This computer" },
    ...store.list().map(({ id, name }) => ({ id, name })),
    ...listAddedDevices(config.addedDevices).map(({ id, name }) => ({ id, name })),
    ...config.castSpeakers.map((speaker) => ({
      id: castSpeakerDeviceId(speaker),
      name: speaker.name,
      namedByDevice: speaker.id !== undefined,
    })),
  ];
}

/** Picks the microphone, camera or speaker for a place, live when Varys runs. */
async function use(
  role: string | undefined,
  device: string,
  place: string | undefined,
  context: UseContext,
): Promise<number> {
  const { output, paths, client } = context;
  if (role === undefined) return printPlaces(context);
  const parsed = parseRole(role);
  if (parsed === undefined || device === "") {
    output.err(useUsage);
    return 2;
  }
  const ref = /^(auto|automatic)$/i.test(device) ? undefined : device;
  const label = roleNames[parsed].toLowerCase();
  try {
    const choice = await client.use({
      role: parsed,
      ...defined({ device: ref, place }),
    });
    const where = place === undefined ? "" : ` in ${choice.place}`;
    if (choice.device === undefined) {
      output.out(`The ${label}${where} is automatic: Varys uses one that is on.`);
    } else if (choice.ready) {
      output.out(`Using the ${label} of ${choice.device.name}${where}.`);
    } else {
      output.out(
        `Picked the ${label} of ${choice.device.name}${where}; Varys uses it once it is on.`,
      );
    }
    return 0;
  } catch (error) {
    if (!(error instanceof NotRunningError)) {
      output.err(errorMessage(error));
      return 1;
    }
  }
  // Varys isn't running: check the name against the paired devices and keep the pick.
  try {
    const config = parseAppConfig(await readConfigFile(paths.config));
    const devices = await configDevices(config, paths);
    const picked = findChoice(new Map(Object.entries(config.places)), devices, ref, place, parsed);
    await savePlaceChoice(paths.config, picked.place, parsed, picked.stored);
    output.out(
      picked.device === undefined
        ? `The ${label} is automatic from the next start.`
        : `Varys uses the ${label} of ${picked.device.name} from the next start.`,
    );
    return 0;
  } catch (error) {
    output.err(errorMessage(error));
    return 1;
  }
}

export const command: Command = {
  help: [
    {
      name: "use",
      args: "[<mic|camera|speaker> <device|auto>] [--place <place>]",
      summary:
        "Pick the microphone, camera or speaker Varys uses, from any device; alone, show what each uses",
      details: "auto lets Varys pick. A pick is kept for the next start.",
      options: [["--place <place>", "Pick for this place"]],
      examples: ["varys use", "varys use camera phone", "varys use mic auto"],
    },
  ],
  run: async (args, { output, paths, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { place: { type: "string" } },
    });
    const [role, ...device] = positionals;
    return use(role, device.join(" ").trim(), values.place, { output, paths, client });
  },
};
