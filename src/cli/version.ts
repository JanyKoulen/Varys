import { readFileSync } from "node:fs";
import { isRecord } from "../core/unknown.js";

/** This copy of Varys's version, from its package.json. */
export function readVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  if (!isRecord(manifest) || typeof manifest.version !== "string") {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}
