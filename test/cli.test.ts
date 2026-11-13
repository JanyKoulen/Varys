import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commands } from "../src/cli/commands.js";
import { commandHelp } from "../src/cli/help.js";
import { run } from "../src/cli/run.js";

async function capture(args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("varys cli", () => {
  it("prints the package version", async () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    const result = await capture(["--version"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(manifest.version);
  });

  it("prints usage without arguments", async () => {
    const result = await capture([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: varys");
    expect(result.out).toContain("notify");
  });

  it("says what Varys is and what to say to it before the commands", async () => {
    const result = await capture(["--help"]);
    const firstLine = result.out.split("\n")[0];
    expect(firstLine).toBe("Varys gives your agent ears, eyes and a voice.");
    expect(result.out.indexOf('Say "Hey Varys"')).toBeLessThan(result.out.indexOf("Usage: varys"));
  });

  it("lists every command, and only real ones", () => {
    const listed = new Set(commandHelp.map((command) => command.name));
    expect([...listed].sort()).toEqual([...Object.keys(commands), "mcp"].sort());
  });

  it("keeps help lines narrow enough for a small terminal", async () => {
    const result = await capture(["--help"]);
    for (const line of result.out.split("\n")) expect(line.length).toBeLessThanOrEqual(92);
  });

  it("rejects unknown commands", async () => {
    const result = await capture(["--nope"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Unknown command: --nope");
    expect(result.out).toBe("");
  });
});
