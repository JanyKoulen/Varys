import { readFileSync } from "node:fs";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

const usage = `Usage: varys [--version]

Varys is in early development and has no commands yet.`;

export function readVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return manifest.version;
}

export function run(args: readonly string[], output: Output): number {
  const [first] = args;
  if (first === undefined) {
    output.out(usage);
    return 0;
  }
  if (first === "--version" || first === "-v") {
    output.out(readVersion());
    return 0;
  }
  if (first === "--help" || first === "-h") {
    output.out(usage);
    return 0;
  }
  output.err(`Unknown argument: ${first}\n\n${usage}`);
  return 1;
}
