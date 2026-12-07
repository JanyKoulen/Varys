import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { errorCode, errorMessage } from "../core/unknown.js";
import { DEVICE_PROTOCOL } from "./protocol.js";

// Adapters: small programs that let a device Varys can't reach by itself join it, such as a
// doorbell behind a cloud service or a smart-home hub. Each is a folder with its code and an
// adapter.json that says how to run it and what settings it takes, in ~/.varys/adapters or among
// the ones Varys ships. A folder is shared as it is, so a new kind of device needs no change to
// Varys. The program speaks the device protocol on its input and output (adapter-stream.ts).
// The idea of a small manifest beside the code comes from Home Assistant integrations and
// Homebridge plugins.

/** Names an adapter and its folder can take: "home-assistant", "webhook". */
export const adapterNamePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Keys of a device's entry that are Varys's own, so no setting may take them. */
export const entryKeys: readonly string[] = ["name", "adapter", "run", "id"];

const setting = z
  .object({
    /** What it is, for the person or agent filling it in. */
    about: z.string().min(1).max(500),
    /** Kept out of Varys's log, and never shown back. */
    secret: z.boolean().optional(),
    /** Varys doesn't start a device without it. */
    required: z.boolean().optional(),
    /** Its value when the device's entry doesn't give one. */
    default: z.unknown().optional(),
  })
  .strict();

/** A program and its arguments, run as they are, never through a shell. */
const command = z.array(z.string().min(1).max(4096)).min(1).max(64);

/** What adapter.json holds. */
export const adapterManifest = z
  .object({
    name: z.string().regex(adapterNamePattern, "use lowercase letters, digits, _ or -"),
    version: z.string().min(1).max(32),
    /** One sentence: what it connects. */
    about: z.string().min(1).max(500),
    /** The device protocol version it speaks. */
    protocol: z.number().int().min(1),
    /** Run in the adapter's folder. `node` is the Node that runs Varys. */
    run: command,
    settings: z
      .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), setting)
      .refine((settings) => Object.keys(settings).every((key) => !entryKeys.includes(key)), {
        message: `a setting can't be called ${entryKeys.join(", ")}`,
      })
      .optional(),
    /** What it brings, for a person or an agent looking for one: "events", "camera". */
    offers: z.array(z.string().min(1).max(32)).max(16).optional(),
  })
  .passthrough();

export type AdapterManifest = z.infer<typeof adapterManifest>;

/** An adapter found in a folder. */
export interface Adapter {
  manifest: AdapterManifest;
  /** Its folder, where its program runs. */
  folder: string;
}

/** The adapters Varys ships, beside its own code. */
export function shippedAdaptersFolder(): string {
  return fileURLToPath(new URL("../../adapters/", import.meta.url));
}

/**
 * Where adapters are looked for, the user's own first, so one they changed or wrote is used
 * over the one Varys ships of the same name.
 */
export function adapterFolders(varysHome: string): string[] {
  return [join(varysHome, "adapters"), shippedAdaptersFolder()];
}

/** A folder holds no adapter at all, rather than a wrong one. */
class NoAdapterHere extends Error {}

/** Reads one adapter's folder. Throws, saying what is wrong, when it isn't one. */
export async function readAdapter(folder: string): Promise<Adapter> {
  let text: string;
  try {
    text = await readFile(join(folder, "adapter.json"), "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new NoAdapterHere(`${folder} has no adapter.json`);
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${folder}/adapter.json isn't JSON: ${errorMessage(error)}`);
  }
  const parsed = adapterManifest.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".") ?? "";
    throw new Error(
      `${folder}/adapter.json: ${where === "" ? "" : `${where} `}${issue?.message ?? "is wrong"}`,
    );
  }
  if (parsed.data.protocol > DEVICE_PROTOCOL) {
    throw new Error(
      `${parsed.data.name} speaks device protocol ${parsed.data.protocol}, newer than this Varys (${DEVICE_PROTOCOL}): update Varys`,
    );
  }
  // Found by its folder's name and listed by its own, so the two must agree.
  if (parsed.data.name !== basename(folder)) {
    throw new Error(
      `${folder}/adapter.json calls it ${parsed.data.name}; name its folder ${parsed.data.name} too`,
    );
  }
  return { manifest: parsed.data, folder };
}

/**
 * The adapter a device names: by its name in the adapter folders, or by its own folder's path.
 * Throws, saying what to do, when there is none.
 */
export async function findAdapter(name: string, folders: readonly string[]): Promise<Adapter> {
  if (name === "~" || name.startsWith("~/")) return readAdapter(join(homedir(), name.slice(1)));
  if (isAbsolute(name)) return readAdapter(resolve(name));
  if (name.startsWith(".")) {
    throw new Error(`"${name}" depends on where Varys runs; give the folder's full path`);
  }
  if (!adapterNamePattern.test(name)) throw new Error(`"${name}" isn't an adapter's name`);
  for (const folder of folders) {
    try {
      return await readAdapter(join(folder, name));
    } catch (error) {
      if (!(error instanceof NoAdapterHere)) throw error;
    }
  }
  throw new Error(
    `There is no adapter called ${name}; put its folder in ${folders[0] ?? "~/.varys/adapters"}`,
  );
}

/** Every adapter in the folders, each name once: the user's own over one Varys ships. */
export async function listAdapters(
  folders: readonly string[],
): Promise<{ adapters: Adapter[]; problems: string[] }> {
  const adapters = new Map<string, Adapter>();
  const problems: string[] = [];
  for (const folder of folders) {
    const names = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of names) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      try {
        const adapter = await readAdapter(join(folder, entry.name));
        if (!adapters.has(adapter.manifest.name)) adapters.set(adapter.manifest.name, adapter);
      } catch (error) {
        problems.push(errorMessage(error));
      }
    }
  }
  return {
    adapters: [...adapters.values()].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name)),
    problems,
  };
}

/**
 * A device's settings for its adapter: what its entry gives beside its name, over the
 * adapter's defaults. Throws, naming them, when a required one is missing.
 */
export function adapterSettings(
  manifest: AdapterManifest,
  entry: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const given = Object.fromEntries(
    Object.entries(entry).filter(([key]) => !entryKeys.includes(key)),
  );
  const settings: Record<string, unknown> = {};
  for (const [key, about] of Object.entries(manifest.settings ?? {})) {
    if (about.default !== undefined) settings[key] = about.default;
  }
  Object.assign(settings, given);
  const missing = Object.entries(manifest.settings ?? {})
    .filter(([key, about]) => about.required === true && settings[key] === undefined)
    .map(([key]) => key);
  if (missing.length > 0) {
    throw new Error(`needs ${missing.map((key) => `--${key}`).join(" and ")}`);
  }
  return settings;
}

/** The values of a device's secret settings, to keep out of the log. */
export function secretValues(
  manifest: AdapterManifest,
  settings: Readonly<Record<string, unknown>>,
): string[] {
  return Object.entries(manifest.settings ?? {})
    .filter(([key, about]) => about.secret === true && settings[key] !== undefined)
    .map(([key]) => {
      const value = settings[key];
      return typeof value === "string" ? value : JSON.stringify(value);
    })
    .filter((value) => value.length >= 4);
}

/** Leaves the values of a device's secret settings out of a line, putting *** in their place. */
export function hiding(secrets: readonly string[]): (text: string) => string {
  return (text) => secrets.reduce((clean, secret) => clean.split(secret).join("***"), text);
}
