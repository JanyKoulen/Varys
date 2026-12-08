import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ControlClient, NotRunningError } from "../../control/control-client.js";
import type { Output } from "../../core/output.js";
import type { VarysPaths } from "../../core/paths.js";
import { errorMessage } from "../../core/unknown.js";
import { castSpeakerDeviceId } from "../../sensors/cast-speakers.js";
import { listAddedDevices } from "../../sensors/device-kinds.js";
import { MAC_AUDIO_DEVICE_ID } from "../../sensors/mac-audio.js";
import { thisComputerDevices } from "../../sensors/this-computer.js";
import { openDeviceStore } from "../../server/devices.js";
import {
  findChoice,
  markSpeaker,
  type PoolDevice,
  parseRole,
  type Role,
  roles,
} from "../../server/places.js";
import {
  type AppConfig,
  parseAppConfig,
  readConfigFile,
  savePlaceChoice,
  saveSpeakerOwners,
} from "../../setup/config.js";

import type { Command } from "../command.js";

const useUsage = [
  "Usage: varys use [<mic|camera|speaker> <device|auto>] [--place <place>], e.g. varys use camera phone",
  "       varys use speaker <device> --shared|--personal, e.g. varys use speaker TV --personal",
].join("\n");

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
          .map((device) =>
            role === "speaker" && place.shared?.includes(device.id)
              ? `${device.name} (shared)`
              : device.name,
          );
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
  const known = await configDevices(config, paths, output);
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
async function configDevices(
  config: AppConfig,
  paths: VarysPaths,
  output: Output,
): Promise<PoolDevice[]> {
  const store = await openDeviceStore(join(paths.home, "devices.json"), {
    log: (line) => output.err(line),
  });
  return [
    ...thisComputerDevices((id) =>
      id === MAC_AUDIO_DEVICE_ID
        ? config.macAudio && process.platform === "darwin"
        : config.computerAudio !== undefined &&
          (process.platform === "linux" || process.platform === "win32"),
    ),
    ...store.list().map(({ id, name }) => ({ id, name })),
    ...listAddedDevices(config.addedDevices).map(({ id, name }) => ({ id, name })),
    ...config.castSpeakers.map((speaker) => ({
      id: castSpeakerDeviceId(speaker),
      name: speaker.name,
      namedByDevice: speaker.id !== undefined,
    })),
  ];
}

/** Says a speaker is one others use too, or the user's own, live when Varys runs. */
async function share(device: string, shared: boolean, context: UseContext): Promise<number> {
  const { output, paths, client } = context;
  const said = (name: string) =>
    shared
      ? `${name} is shared: Varys talks there only when you're beside it or pick it.`
      : `${name} is yours: Varys talks there like any other speaker.`;
  try {
    const answer = await client.share({ device, shared });
    output.out(said(answer.device.name));
    return 0;
  } catch (error) {
    if (!(error instanceof NotRunningError)) {
      output.err(errorMessage(error));
      return 1;
    }
  }
  // Varys isn't running: check the name against the devices it knows and keep it.
  try {
    const config = parseAppConfig(await readConfigFile(paths.config));
    const devices = await configDevices(config, paths, output);
    const found = findChoice(
      new Map(Object.entries(config.places)),
      devices,
      device,
      undefined,
      "speaker",
    );
    if (found.device === undefined || found.stored === undefined) throw new Error(useUsage);
    await saveSpeakerOwners(
      paths.config,
      markSpeaker(config.speakerOwners, found.device, found.stored, shared, devices),
    );
    output.out(said(found.device.name));
    return 0;
  } catch (error) {
    output.err(errorMessage(error));
    return 1;
  }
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
      device: ref,
      place,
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
    const devices = await configDevices(config, paths, output);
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
      details:
        "auto lets Varys pick. A pick is kept for the next start. A speaker others use too, such as the family's TV (every TV, unless you say it is yours), speaks for you only when you're beside it or pick it.",
      options: [
        ["--place <place>", "Pick for this place"],
        ["--shared", "Instead of picking: others use this speaker too"],
        ["--personal", "Instead of picking: this speaker is yours"],
      ],
      examples: [
        "varys use",
        "varys use camera phone",
        "varys use mic auto",
        'varys use speaker "Living room TV" --shared',
      ],
    },
  ],
  run: async (args, { output, paths, client }) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        place: { type: "string" },
        shared: { type: "boolean" },
        personal: { type: "boolean" },
      },
    });
    const [role, ...device] = positionals;
    const context = { output, paths, client };
    const name = device.join(" ").trim();
    if (values.shared === true || values.personal === true) {
      const speaker =
        values.shared !== values.personal &&
        role !== undefined &&
        parseRole(role) === "speaker" &&
        name !== "" &&
        !/^(auto|automatic)$/i.test(name);
      if (!speaker) {
        output.err(useUsage);
        return 2;
      }
      return share(name, values.shared === true, context);
    }
    return use(role, name, values.place, context);
  },
};
