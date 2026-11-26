import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { command } from "../../src/cli/commands/console.js";
import type { ControlClient } from "../../src/control/control-client.js";
import { NotRunningError } from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";

const link = "https://localhost:8443/console/?key=aaaaaaaaaaaaaaaaaaaaaa";

function context(options: {
  running: boolean;
  interactive: boolean;
  open?: (url: string) => Promise<void>;
}) {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const client = {
    async watch(onState: (state: { consoleUrl?: string }) => void) {
      if (!options.running) throw new NotRunningError();
      onState({ consoleUrl: link });
    },
  } as unknown as ControlClient;
  const value: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: "/nowhere" }),
    client,
    env: {},
    readStdin: async () => "",
    interactive: options.interactive,
    openLink:
      options.open ??
      (async (url) => {
        opened.push(url);
      }),
  };
  return { value, out, err, opened };
}

describe("varys console", () => {
  it("opens the running Varys's console link, key and all, in the browser", async () => {
    const { value, out, opened } = context({ running: true, interactive: true });
    expect(await command.run([], value)).toBe(0);
    expect(opened).toEqual([link]);
    expect(out.join("\n")).toContain("Click Start camera and microphone");
    // The link on a line of its own, nothing around it, to copy if the browser didn't open.
    expect(out).toContain(`If it didn't open: ${link}`);
  });

  it("prints only the link with --print, or when no one is at the terminal", async () => {
    for (const [args, interactive] of [
      [["--print"], true],
      [[], false],
    ] as const) {
      const { value, out, opened } = context({ running: true, interactive });
      expect(await command.run([...args], value)).toBe(0);
      expect(out).toEqual([link]);
      expect(opened).toEqual([]);
    }
  });

  it("prints the link when the browser can't be opened", async () => {
    const { value, out, err } = context({
      running: true,
      interactive: true,
      open: async () => {
        throw new Error("spawn xdg-open ENOENT");
      },
    });
    expect(await command.run([], value)).toBe(1);
    expect(err.join("\n")).toContain("spawn xdg-open ENOENT");
    expect(out).toEqual([link]);
  });

  it("says to start Varys when it isn't running", async () => {
    const { value, err, opened } = context({ running: false, interactive: true });
    expect(await command.run([], value)).toBe(1);
    expect(err).toEqual(["Varys isn't running. Start it with `varys start`, then run this again."]);
    expect(opened).toEqual([]);
  });
});
