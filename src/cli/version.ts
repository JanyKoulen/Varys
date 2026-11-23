import { readFileSync } from "node:fs";
import { isRecord } from "../core/unknown.js";

function readManifest(): unknown {
  return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
}

/** This copy of Varys's version, from its package.json. */
export function readVersion(): string {
  const manifest = readManifest();
  if (!isRecord(manifest) || typeof manifest.version !== "string") {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}

/** Where Varys's bugs are reported, from its package.json; undefined if it names no place. */
export function readBugsUrl(): string | undefined {
  try {
    const manifest = readManifest();
    const bugs = isRecord(manifest) ? manifest.bugs : undefined;
    return isRecord(bugs) && typeof bugs.url === "string" ? bugs.url : undefined;
  } catch {
    return undefined;
  }
}
