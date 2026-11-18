import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpToolTimeout } from "../../src/cli/commands/mcp.js";
import { varysPaths } from "../../src/core/paths.js";
import { connectAgents } from "../../src/setup/agents.js";
import {
  setCodexToolTimeout,
  toolTimeoutSeconds,
  withToolTimeout,
} from "../../src/setup/codex-config.js";

describe("Codex's time per tool call", () => {
  it("is long enough for the longest watch", () => {
    expect(toolTimeoutSeconds).toBe(660);
  });

  it("goes into Varys's server table, after its settings", () => {
    const text = [
      'model = "gpt-5"',
      "",
      "[mcp_servers.varys]",
      'command = "node"',
      'args = ["/opt/varys/main.js", "mcp"]',
      "",
      "[mcp_servers.github]",
      'command = "gh-mcp"',
      "",
    ].join("\n");
    expect(withToolTimeout(text, 660)).toBe(
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.varys]",
        'command = "node"',
        'args = ["/opt/varys/main.js", "mcp"]',
        "tool_timeout_sec = 660",
        "",
        "[mcp_servers.github]",
        'command = "gh-mcp"',
        "",
      ].join("\n"),
    );
  });

  it("replaces an earlier setting rather than adding a second, and leaves other servers alone", () => {
    const text = [
      "[mcp_servers.github]",
      "tool_timeout_sec = 30",
      '[mcp_servers."varys"] # added by codex',
      "tool_timeout_sec = 60",
      'command = "node"',
    ].join("\n");
    expect(withToolTimeout(text, 660)).toBe(
      [
        "[mcp_servers.github]",
        "tool_timeout_sec = 30",
        '[mcp_servers."varys"] # added by codex',
        "tool_timeout_sec = 660",
        'command = "node"',
      ].join("\n"),
    );
  });

  it("keeps the setting out of a sub-table such as the server's env", () => {
    const text = ["[mcp_servers.varys]", 'command = "node"', "[mcp_servers.varys.env]", 'A = "1"'];
    expect(withToolTimeout(text.join("\n"), 660)?.split("\n")).toEqual([
      "[mcp_servers.varys]",
      'command = "node"',
      "tool_timeout_sec = 660",
      "[mcp_servers.varys.env]",
      'A = "1"',
    ]);
  });

  it("changes nothing without Varys's server", () => {
    expect(withToolTimeout('[mcp_servers.varys_old]\ncommand = "x"\n', 660)).toBeUndefined();
    expect(withToolTimeout("", 660)).toBeUndefined();
  });

  it("is read from `varys mcp --tool-timeout`, and ignored when it isn't a whole number", () => {
    expect(mcpToolTimeout(["--tool-timeout", "660"])).toBe(660);
    expect(mcpToolTimeout([])).toBeUndefined();
    expect(mcpToolTimeout(["--tool-timeout"])).toBeUndefined();
    expect(mcpToolTimeout(["--tool-timeout", "soon"])).toBeUndefined();
    expect(mcpToolTimeout(["--tool-timeout", "-5"])).toBeUndefined();
  });
});

describe("connecting Codex", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-codex-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "keeps a config.toml linked from a dotfiles folder a link, and changes the real one",
    async () => {
      await mkdir(join(root, "dotfiles"));
      await mkdir(join(root, "codex"));
      const real = join(root, "dotfiles", "config.toml");
      await writeFile(real, '[mcp_servers.varys]\ncommand = "node"\n');
      const link = join(root, "codex", "config.toml");
      await symlink(real, link);
      expect(await setCodexToolTimeout(link, 660)).toBe(true);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(real, "utf8")).toContain("tool_timeout_sec = 660");
    },
  );

  it("registers the server with its timeout and gives it that long in config.toml", async () => {
    const codexHome = join(root, "codex");
    const config = join(codexHome, "config.toml");
    await mkdir(codexHome, { recursive: true });
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.home, { recursive: true });
    const execs: string[][] = [];
    const lines: string[] = [];
    // What `codex mcp add` does: writes the server's table.
    const exec = async (command: string, args: string[]) => {
      execs.push([command, ...args]);
      if (args[1] === "add") {
        const [mcpCommand, ...mcpArgs] = args.slice(args.indexOf("--") + 1);
        await writeFile(
          config,
          `[mcp_servers.varys]\ncommand = ${JSON.stringify(mcpCommand)}\nargs = ${JSON.stringify(mcpArgs)}\n`,
        );
      }
      return 0;
    };

    const connected = await connectAgents({
      agents: ["codex"],
      paths,
      env: { CODEX_HOME: codexHome },
      userHome: join(root, "user"),
      exec,
      cli: ["node", "/opt/varys/cli/main.js"],
      say: (line) => lines.push(line),
      skillSource: join(root, "no-skill"),
      packageRoot: root,
    });

    expect(connected.agents.codex).toBe(true);
    expect(execs).toContainEqual([
      "codex",
      "mcp",
      "add",
      "varys",
      "--",
      "node",
      "/opt/varys/cli/main.js",
      "mcp",
      "--tool-timeout",
      "660",
    ]);
    expect(await readFile(config, "utf8")).toContain("tool_timeout_sec = 660");
    expect(lines).toContain(
      "  Codex waits up to 11 minutes for Varys's tools, so a watch runs its full time.",
    );
  });
});
