import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commandNames, loadCommand } from "../src/cli/commands/index.js";
import { listedCommands } from "../src/cli/help.js";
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

  it("lists every command once, and only real ones", () => {
    expect([...listedCommands].sort()).toEqual([...commandNames].sort());
  });

  it("keeps help lines narrow enough for a small terminal", async () => {
    const result = await capture(["--help"]);
    for (const line of result.out.split("\n")) expect(line.length).toBeLessThanOrEqual(92);
  });

  it("rejects unknown commands", async () => {
    const result = await capture(["--nope"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Unknown command: --nope");
    expect(result.err).toContain("`varys --help`");
    expect(result.out).toBe("");
  });

  it("suggests the command a typo most likely meant", async () => {
    expect((await capture(["strat"])).err).toContain("Did you mean `varys start`?");
    expect((await capture(["tel"])).err).toContain("Did you mean `varys tell`?");
    expect((await capture(["xyzzy"])).err).not.toContain("Did you mean");
  });

  it("prints one command's help for --help, -h or varys help <command>", async () => {
    for (const args of [
      ["look", "--help"],
      ["look", "-h"],
      ["help", "look"],
    ]) {
      const result = await capture(args);
      expect(result.code).toBe(0);
      expect(result.out).toContain("Usage: varys look [--photo | --sharp | --spoke]");
      expect(result.out).toContain("varys look --photo");
      expect(result.out).not.toContain("Usage: varys [<command>]");
    }
  });

  it("names in each command's help only options the command takes", async () => {
    // Where a command reads its options, when it isn't the command's own file.
    const parsedIn: Partial<Record<string, string>> = {
      setup: "src/setup/setup.ts",
      start: "src/app/start.ts",
    };
    for (const name of commandNames) {
      const command = await loadCommand(name);
      const source = readFileSync(parsedIn[name] ?? `src/cli/commands/${name}.ts`, "utf8");
      for (const entry of command?.help ?? []) {
        const words = [entry.args ?? "", ...(entry.options ?? []).map(([flag]) => flag)];
        for (const [, flag] of words.join(" ").matchAll(/--([a-z][a-z-]*)/g)) {
          const parsed = new RegExp(`(?:\\b|")${flag}"?: \\{ type:|"--${flag}"`);
          expect(source, `varys ${name} --${flag}`).toMatch(parsed);
        }
      }
    }
  });

  it("has help for every command, run before the command itself", async () => {
    for (const name of commandNames) {
      const result = await capture([name, "--help"]);
      expect(result.code, name).toBe(0);
      expect(result.out, name).toContain(`Usage: varys ${name}`);
    }
  });

  it("exits with 2 and points to the command's help when it is called wrongly", async () => {
    for (const args of [
      ["look", "--bogus"],
      ["say", "--device"],
      ["setup", "--agent", "hermes"],
      ["start", "--port", "0"],
    ]) {
      const result = await capture(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.err, args.join(" ")).toContain(
        `\`varys ${args[0]} --help\` shows how to use it.`,
      );
    }
    expect((await capture(["look", "--bogus"])).err).toContain(
      "`varys look` has no --bogus option.",
    );
  });

  it("says in plain words what was wrong with an option, and the one most likely meant", async () => {
    expect((await capture(["say", "--devce", "hi"])).err).toContain(
      "`varys say` has no --devce option. Did you mean --device?",
    );
    expect((await capture(["look", "--phot"])).err).toContain("Did you mean --photo?");
    expect((await capture(["say", "--device"])).err).toContain("--device needs a value after it.");
    expect((await capture(["start", "--verbose=yes"])).err).toContain(
      "--verbose is on or off: it takes no value after it.",
    );
    const nothingClose = (await capture(["say", "--zzzzzz", "hi"])).err;
    expect(nothingClose).toContain("`varys say` has no --zzzzzz option.");
    expect(nothingClose).not.toContain("Did you mean");
  });

  it("says so when varys help names no command", async () => {
    const result = await capture(["help", "nope"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Unknown command: nope");
  });
});
