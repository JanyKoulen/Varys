import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { run } from "../src/cli/run.js";

function capture(args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = run(args, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("varys cli", () => {
  it("prints the package version", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    const result = capture(["--version"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(manifest.version);
  });

  it("prints usage without arguments", () => {
    const result = capture([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: varys");
  });

  it("rejects unknown arguments", () => {
    const result = capture(["--nope"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Unknown argument: --nope");
    expect(result.out).toBe("");
  });
});
