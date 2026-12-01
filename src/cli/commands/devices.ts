import { readFile } from "node:fs/promises";
import { NotRunningError } from "../../control/control-client.js";
import type { PlacesResponse } from "../../control/control-protocol.js";
import { defined } from "../../core/defined.js";
import { traceFilePath } from "../../core/trace-file.js";
import { errorMessage } from "../../core/unknown.js";
import type { DeviceKind } from "../../sensors/device-kind.js";
import { deviceKinds, listAddedDevices } from "../../sensors/device-kinds.js";
import {
  ADDED_DEVICES_CHECK_MS,
  ConfigError,
  parseAppConfig,
  readConfigFile,
  removeAddedDevice,
  saveAddedDevice,
} from "../../setup/config.js";
import type { Command, CommandContext } from "../command.js";

// Adds, changes and takes out the devices config.json adds, such as cameras by address and
// programs that record or play, so neither the user nor their agent edits the file by hand. A
// running Varys uses the change within seconds; this says whether the device came on, or why not.

const usage = [
  "Usage: varys devices                                  the devices config.json adds",
  "       varys devices add <kind> <name> [--setting <value> …]",
  "       varys devices remove <name>",
  "Kinds:",
  ...deviceKinds.map((kind) => `  ${kind.noun}: ${kind.example}`),
  "What each setting does: docs/devices.md in the Varys folder.",
].join("\n");

/** How long a device gets to come on before Varys says what it last said about it. */
const COME_ON_MS = 12_000;
const CHECK_MS = 500;

/** A kind by its noun or its key: "camera", "cameras", "program". */
function kindNamed(name: string): DeviceKind | undefined {
  const wanted = name.toLowerCase();
  return deviceKinds.find((kind) => kind.noun === wanted || kind.key.toLowerCase() === wanted);
}

/**
 * A setting's value as typed: a number, true or false, a JSON list or object, or else the text
 * itself.
 */
function typedValue(text: string): unknown {
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (text === "true" || text === "false") return text === "true";
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * The settings after a device's name, `--frames-per-second 1 --echo-cancelling`, as its entry's
 * fields: `{ framesPerSecond: 1, echoCancelling: true }`. Undefined when a word isn't a setting.
 */
export function settingsOf(args: readonly string[]): Record<string, unknown> | undefined {
  const settings: Record<string, unknown> = {};
  for (let at = 0; at < args.length; at++) {
    const flag = args[at] ?? "";
    if (!flag.startsWith("--") || flag.length < 3) return undefined;
    const [rawKey, inline] = flag.slice(2).split(/=(.*)/s, 2);
    const key = (rawKey ?? "").replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    if (inline !== undefined) settings[key] = typedValue(inline);
    else {
      const next = args[at + 1];
      if (next === undefined || next.startsWith("--")) settings[key] = true;
      else {
        settings[key] = typedValue(next);
        at += 1;
      }
    }
  }
  return settings;
}

/** The roles a device is on for, in any place: "camera", "microphone and speaker". */
function onAs(places: PlacesResponse["places"], id: string): string[] {
  return (["microphone", "camera", "speaker"] as const).filter((role) =>
    places.some((place) => place.options[role].some((device) => device.id === id)),
  );
}

/** What Varys last said about the device today, in its log: "no picture (…); trying again". */
export async function lastSaid(context: CommandContext, name: string): Promise<string | undefined> {
  const today = traceFilePath(context.paths.logs, (context.now ?? (() => new Date()))());
  const text = await readFile(today, "utf8").catch(() => "");
  const lines = text.split("\n");
  const started = lines.findLastIndex((line) => line.startsWith("==== Varys started"));
  const prefix = `server: ${name}: `;
  const line = lines
    .slice(Math.max(started, 0))
    .findLast((each) => each.includes(prefix) && !/ on$| is back$/.test(each));
  return line?.slice(line.indexOf(prefix) + prefix.length).trim();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits for a running Varys to have the device on, then says how it is. One whose settings
 * changed (`restarts`) is the old one until Varys reads config.json again, so it counts only
 * after that.
 */
async function report(
  context: CommandContext,
  id: string,
  name: string,
  restarts: boolean,
): Promise<void> {
  const { output, client } = context;
  const now = () => (context.now ?? (() => new Date()))().getTime();
  const deadline = now() + COME_ON_MS;
  const notBefore = restarts ? now() + ADDED_DEVICES_CHECK_MS + 500 : 0;
  for (;;) {
    let places: PlacesResponse["places"];
    try {
      places = await client.places();
    } catch (error) {
      if (error instanceof NotRunningError) {
        output.out("Varys isn't running; it uses it from its next start.");
        return;
      }
      throw error;
    }
    const roles = onAs(places, id);
    if (roles.length > 0 && now() >= notBefore) {
      output.out(`${name} is on, as a ${roles.join(" and ")}.`);
      output.out(
        `To have Varys use it rather than another: varys use ${roles[0] === "microphone" ? "mic" : roles[0]} "${name}"`,
      );
      return;
    }
    if (now() >= deadline) break;
    await wait(CHECK_MS);
  }
  const said = await lastSaid(context, name);
  output.out(
    said === undefined
      ? `${name} isn't on yet; Varys keeps trying. \`varys devices\` shows when it is.`
      : `${name} isn't on yet: ${said}. \`varys doctor\` says more.`,
  );
}

/** A device's name as one word on a command line: "Kitchen" in double quotes, Living room 55" screen in single. */
function quoted(name: string): string {
  return name.includes('"') && !name.includes("'")
    ? `'${name}'`
    : `"${name.replaceAll('"', '\\"')}"`;
}

/**
 * The devices Varys found on the network by itself that no place uses or has picked, each with
 * the roles it could take: the ones to offer.
 */
export function foundNotInUse(
  places: PlacesResponse["places"],
): { name: string; model?: string; roles: ("microphone" | "camera" | "speaker")[] }[] {
  const inUse = new Set(
    places.flatMap((place) => [
      ...Object.values(place.chosen),
      ...Object.values(place.using).flatMap((device) =>
        device === undefined ? [] : [device.id, device.name],
      ),
    ]),
  );
  const found = new Map<
    string,
    { name: string; model?: string; roles: ("microphone" | "camera" | "speaker")[] }
  >();
  for (const place of places) {
    for (const role of ["microphone", "camera", "speaker"] as const) {
      for (const device of place.options[role]) {
        if (device.found !== true || inUse.has(device.id) || inUse.has(device.name)) continue;
        const entry = found.get(device.id) ?? {
          name: device.name,
          ...defined({ model: device.model }),
          roles: [],
        };
        if (!entry.roles.includes(role)) entry.roles.push(role);
        found.set(device.id, entry);
      }
    }
  }
  return [...found.values()];
}

async function list(context: CommandContext): Promise<number> {
  const { output, client, paths } = context;
  const added = listAddedDevices(parseAppConfig(await readConfigFile(paths.config)).addedDevices);
  const places = await client.places().catch((error: unknown) => {
    if (error instanceof NotRunningError) return undefined;
    throw error;
  });
  if (added.length === 0) output.out("config.json adds no devices.");
  else {
    output.out("Devices config.json adds:");
    for (const device of added) {
      const roles = places === undefined ? undefined : onAs(places, device.id);
      const state =
        roles === undefined ? "" : roles.length > 0 ? `: on as ${roles.join(" and ")}` : ": not on";
      output.out(`  ${device.name} (${device.kind})${state}`);
    }
  }
  const found = places === undefined ? [] : foundNotInUse(places);
  if (found.length > 0) {
    output.out("Found on the network, not in use yet:");
    for (const device of found) {
      const role = device.roles[0] === "microphone" ? "mic" : device.roles[0];
      output.out(
        `  ${device.name} (${[device.model, device.roles.join(" and ")].filter(Boolean).join(", ")}): varys use ${role} ${quoted(device.name)}`,
      );
    }
  }
  output.out(
    "Phones, Cast speakers and the computer's own: `varys use`. Add a device: `varys devices add`.",
  );
  return 0;
}

async function add(args: string[], context: CommandContext): Promise<number> {
  const { output, paths } = context;
  const [kindName, name, ...rest] = args;
  const kind = kindName === undefined ? undefined : kindNamed(kindName);
  const settings = settingsOf(rest);
  if (kind === undefined || name === undefined || name.startsWith("--") || settings === undefined) {
    output.err(usage);
    return 2;
  }
  try {
    const { entry, changed, restarts } = await saveAddedDevice(paths.config, kind, {
      name,
      ...settings,
    });
    output.out(`${changed ? "Changed" : "Added"} the ${kind.noun} ${entry.name}.`);
    await report(context, kind.deviceId(entry), entry.name, restarts);
    return 0;
  } catch (error) {
    // A wrong setting is a wrong call, and says what is wrong; anything else went wrong.
    output.err(errorMessage(error));
    return error instanceof ConfigError ? 2 : 1;
  }
}

async function remove(args: string[], context: CommandContext): Promise<number> {
  const { output, paths } = context;
  const name = args.join(" ").trim();
  if (name === "") {
    output.err(usage);
    return 2;
  }
  const removed = await removeAddedDevice(paths.config, name);
  if (removed === undefined) {
    const added = listAddedDevices(parseAppConfig(await readConfigFile(paths.config)).addedDevices);
    output.err(
      added.length === 0
        ? `config.json adds no device called ${name}; it adds none at all.`
        : `config.json adds no device called ${name}. It adds: ${added.map((device) => device.name).join(", ")}.`,
    );
    return 1;
  }
  output.out(`Took out the ${removed.kind.noun} ${removed.name}; a running Varys lets it go now.`);
  return 0;
}

export const command: Command = {
  help: [
    {
      name: "devices",
      args: "[add <kind> <name> --<setting> <value> … | remove <name>]",
      summary:
        "List, add, change or remove the devices you add by hand, such as cameras by address and programs that record or play",
      details: "They are kept in config.json, and a running Varys uses a change at once.",
      examples: [
        "varys devices",
        ...deviceKinds.map((kind) => kind.example),
        'varys devices remove "Front door"',
      ],
    },
  ],
  run: async (args, context) => {
    const [action, ...rest] = args;
    try {
      if (action === undefined) return await list(context);
      if (action === "add") return await add(rest, context);
      if (action === "remove") return await remove(rest, context);
    } catch (error) {
      context.output.err(errorMessage(error));
      return 1;
    }
    context.output.err(usage);
    return 2;
  },
};
