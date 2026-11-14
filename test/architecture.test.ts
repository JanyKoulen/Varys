import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

// Which src folder may use which. Each folder sits in a layer and may import only from its own
// folder and from folders in lower layers, never sideways or up. Folders in one layer don't know
// about each other, so each can be read, tested and changed on its own. Biome's noImportCycles
// keeps single files from importing each other in a loop; this keeps the folders in order.
// AGENTS.md describes the layers in words.
const layers: readonly (readonly string[])[] = [
  // Vocabulary and plumbing every part shares: events, provider interfaces, paths, files.
  ["core"],
  // Devices Varys talks to, and Varys's own files.
  ["sensors", "memory"],
  // Hearing and speaking, seeing, running coding agents, the phone console's protocol and page.
  ["voice", "vision", "agents", "console"],
  // The server phones connect to, the user's agent sessions, routines.
  ["server", "chats", "routines"],
  // Talking with the user.
  ["conversation"],
  // What agents ask of Varys's senses (now, watch, when, learn), and conversation tapes.
  ["senses", "recording"],
  // The local endpoint the command line and the MCP server reach the running Varys through.
  ["control"],
  // The user's installation: config.json, hooks, keys, models, doctor.
  ["setup"],
  // The running Varys of `varys start`, built from everything below.
  ["app"],
  // Varys's MCP server for agents.
  ["mcp"],
  // The command line.
  ["cli"],
];

/**
 * Folders another program loads on its own, e.g. OpenCode runs src/opencode's plugin in its own
 * process: they import nothing from the rest of Varys, and nothing imports them.
 */
const standalone: readonly string[] = ["opencode"];

const root = resolve(import.meta.dirname, "..");
const src = join(root, "src");

const layerOf = new Map(layers.flatMap((folders, layer) => folders.map((f) => [f, layer])));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** Every relative module a file imports, statically, as a type, re-exported or dynamically. */
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const specifiers = [
    ...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["'](\.[^"']+)["']/gms),
    ...text.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/g),
  ].map((match) => match[1] as string);
  return specifiers.map((specifier) => resolve(dirname(file), specifier));
}

function folderOf(path: string): string {
  return relative(src, path).split(sep)[0] as string;
}

describe("src folders", () => {
  const folders = readdirSync(src, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  it("each have a layer", () => {
    const placed = [...layerOf.keys(), ...standalone];
    expect(folders.filter((folder) => !placed.includes(folder))).toEqual([]);
    expect(placed.filter((folder) => !folders.includes(folder))).toEqual([]);
  });

  it("are each on AGENTS.md's code map", () => {
    const map = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(folders.filter((folder) => !map.includes(`| \`${folder}\` |`))).toEqual([]);
  });

  it("import only from their own folder and lower layers", () => {
    const wrong: string[] = [];
    for (const file of sourceFiles(src)) {
      const from = folderOf(file);
      for (const target of importsOf(file)) {
        const to = folderOf(target);
        if (to === from || to.startsWith("..")) continue;
        const apart = standalone.includes(from) || standalone.includes(to);
        if (!apart && (layerOf.get(to) ?? Number.POSITIVE_INFINITY) < (layerOf.get(from) ?? -1))
          continue;
        wrong.push(
          `${relative(root, file)} imports ${relative(root, target)}: ${from} can't use ${to}`,
        );
      }
    }
    expect(wrong).toEqual([]);
  });
});
