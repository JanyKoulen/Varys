import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLabel, agentShortLabel, findSessionAgent } from "../../src/agents/kinds.js";
import { mcpToolTimeout } from "../../src/cli/commands/mcp.js";
import { askerName } from "../../src/mcp/server.js";
import { installSkill } from "../../src/setup/agents.js";
import {
  connectMoreAgents,
  cursorHooksWith,
  cursorMcpWith,
  geminiSettingsWith,
  moreAgentFiles,
  moreAgentStatus,
  openCodeMcpArgs,
  openCodePluginFile,
} from "../../src/setup/more-agents.js";

const cli = ["/usr/bin/node", "/opt/varys/dist/cli/main.js"];

describe("Gemini CLI's settings", () => {
  it("get Varys's server, with time for a long watch, and its hooks, keeping the user's", () => {
    const user = {
      theme: "dark",
      mcpServers: { github: { command: "gh-mcp" } },
      hooks: { BeforeAgent: [{ matcher: "*", hooks: [{ type: "command", command: "mine" }] }] },
    };
    const next = geminiSettingsWith(user, cli);
    expect(next.theme).toBe("dark");
    expect(next.mcpServers).toEqual({
      github: { command: "gh-mcp" },
      varys: {
        command: "/usr/bin/node",
        args: ["/opt/varys/dist/cli/main.js", "mcp", "--tool-timeout", "660"],
        timeout: 660_000,
      },
    });
    const hooks = next.hooks as Record<string, { hooks: { command: string }[] }[]>;
    expect(Object.keys(hooks).sort()).toEqual(
      ["AfterAgent", "BeforeAgent", "Notification", "SessionEnd", "SessionStart"].sort(),
    );
    expect(hooks.BeforeAgent?.map((group) => group.hooks[0]?.command)).toEqual([
      "mine",
      "/usr/bin/node /opt/varys/dist/cli/main.js notify --source gemini-cli",
    ]);
  });

  it("don't change when set up again, and lose only Varys's parts when taken out", () => {
    const user = { mcpServers: { github: { command: "gh-mcp" } } };
    const once = geminiSettingsWith(user, cli);
    expect(geminiSettingsWith(once, cli)).toEqual(once);
    expect(geminiSettingsWith(once, undefined)).toEqual(user);
    expect(geminiSettingsWith({}, undefined)).toEqual({});
  });
});

describe("Cursor's files", () => {
  it("get Varys's server and flat hooks, but no prompt hook that could hold a prompt back", () => {
    expect(cursorMcpWith({}, cli)).toEqual({
      mcpServers: {
        varys: { command: "/usr/bin/node", args: ["/opt/varys/dist/cli/main.js", "mcp"] },
      },
    });
    const hooks = cursorHooksWith({ hooks: { afterFileEdit: [{ command: "./format.sh" }] } }, cli);
    expect(hooks.version).toBe(1);
    expect(Object.keys(hooks.hooks as object).sort()).toEqual(
      ["afterAgentResponse", "afterFileEdit", "sessionEnd", "sessionStart", "stop"].sort(),
    );
    expect((hooks.hooks as Record<string, unknown>).stop).toEqual([
      { command: "/usr/bin/node /opt/varys/dist/cli/main.js notify --source cursor", timeout: 5 },
    ]);
  });

  it("go back to what they were when Varys is taken out", () => {
    const mcp = { mcpServers: { other: { command: "x" } } };
    expect(cursorMcpWith(cursorMcpWith(mcp, cli), undefined)).toEqual(mcp);
    expect(cursorMcpWith({}, undefined)).toEqual({});
    const hooks = { version: 1, hooks: { stop: [{ command: "./mine.sh" }] } };
    expect(cursorHooksWith(cursorHooksWith(hooks, cli), undefined)).toEqual(hooks);
    expect(cursorHooksWith({}, undefined)).toEqual({});
  });
});

describe("connecting Gemini CLI and Cursor", () => {
  let home: string;
  let lines: string[];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-more-"));
    lines = [];
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("connects only the agents that are installed", async () => {
    const result = await connectMoreAgents({ userHome: home, cli, say: (l) => lines.push(l) });
    expect(result).toEqual({ connected: [], problems: 0 });
    expect(lines).toEqual([]);
  });

  it("writes both agents' files, and leaves Cursor's hooks to Claude Code's when it runs them", async () => {
    await mkdir(join(home, ".gemini"));
    await mkdir(join(home, ".cursor"));
    const files = moreAgentFiles(home);
    const result = await connectMoreAgents({
      userHome: home,
      cli,
      say: (l) => lines.push(l),
      cursorRunsClaudeHooks: true,
    });
    expect(result).toEqual({ connected: ["gemini-cli", "cursor"], problems: 0 });
    expect(JSON.parse(await readFile(files.geminiSettings, "utf8")).mcpServers.varys).toBeDefined();
    expect(JSON.parse(await readFile(files.cursorMcp, "utf8")).mcpServers.varys).toBeDefined();
    expect(await readFile(files.cursorHooks, "utf8").catch(() => "none")).toBe("none");
    expect(lines.at(-1)).toContain("it runs Claude Code's Varys hooks");
  });

  it("gives Gemini CLI the skill in ~/.agents/skills, without Codex", async () => {
    const source = join(home, "skill");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: varys\n---\n");
    expect(await installSkill(home, source, ["gemini-cli"])).toEqual([
      join(home, ".agents", "skills", "varys"),
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a settings file linked from a dotfiles folder a link, and changes the real one",
    async () => {
      await mkdir(join(home, ".gemini"));
      await mkdir(join(home, "dotfiles"));
      const real = join(home, "dotfiles", "gemini.json");
      await writeFile(real, '{"theme":"dark"}\n');
      const files = moreAgentFiles(home);
      await symlink(real, files.geminiSettings);
      await connectMoreAgents({ userHome: home, cli, say: (l) => lines.push(l) });
      expect((await lstat(files.geminiSettings)).isSymbolicLink()).toBe(true);
      expect(JSON.parse(await readFile(real, "utf8"))).toMatchObject({
        theme: "dark",
        mcpServers: { varys: expect.anything() },
      });
    },
  );

  it("leaves a settings file it can't read as it was, and says so", async () => {
    await mkdir(join(home, ".gemini"));
    const files = moreAgentFiles(home);
    // Gemini CLI allows comments; Varys would lose them by rewriting the file.
    const text = '{\n  // mine\n  "theme": "dark"\n}\n';
    await writeFile(files.geminiSettings, text);
    const result = await connectMoreAgents({ userHome: home, cli, say: (l) => lines.push(l) });
    expect(result).toEqual({ connected: [], problems: 1 });
    expect(await readFile(files.geminiSettings, "utf8")).toBe(text);
    expect(lines[0]).toContain("so left it as it was");
  });
});

describe("connecting OpenCode", () => {
  let home: string;
  let lines: string[];
  let execs: string[][];
  const exec = async (command: string, args: string[]) => {
    execs.push([command, ...args]);
    return 0;
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-opencode-"));
    lines = [];
    execs = [];
    await mkdir(join(home, ".config", "opencode"), { recursive: true });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("adds Varys's tools with OpenCode's own command, and its plugin from this copy", async () => {
    const result = await connectMoreAgents({
      userHome: home,
      cli,
      say: (l) => lines.push(l),
      exec,
      packageRoot: "/opt/varys",
      platform: "darwin",
    });
    expect(result).toEqual({ connected: ["opencode"], problems: 0 });
    expect(execs).toEqual([["opencode", ...openCodeMcpArgs(cli)]]);
    expect(openCodeMcpArgs(cli).at(-1)).toBe("--tool-timeout=60");
    expect(mcpToolTimeout(["--tool-timeout=60"])).toBe(60);
    const plugin = await readFile(moreAgentFiles(home).openCodePlugin, "utf8");
    const entry = join("/opt/varys", "dist", "opencode", "plugin.js");
    expect(plugin).toBe(openCodePluginFile(entry));
    expect(plugin).toContain(`export { VarysPlugin } from "${pathToFileURL(entry).href}";`);
    expect(lines.at(-1)).toContain("Restart OpenCode");
  });

  it("gives Windows the tools without the plugin, and says when OpenCode refused them", async () => {
    const refused = async () => 1;
    const result = await connectMoreAgents({
      userHome: home,
      cli,
      say: (l) => lines.push(l),
      exec: refused,
      packageRoot: "/opt/varys",
      platform: "win32",
    });
    expect(result).toEqual({ connected: [], problems: 1 });
    expect(await readFile(moreAgentFiles(home).openCodePlugin, "utf8").catch(() => "none")).toBe(
      "none",
    );
  });

  it("takes the plugin out again", async () => {
    const options = {
      userHome: home,
      say: (l: string) => lines.push(l),
      exec,
      packageRoot: "/opt/varys",
    };
    await connectMoreAgents({ ...options, cli, platform: "linux" });
    await connectMoreAgents(options);
    expect(await readFile(moreAgentFiles(home).openCodePlugin, "utf8").catch(() => "none")).toBe(
      "none",
    );
    expect(lines.at(-1)).toContain('remove "varys" under "mcp"');
  });
});

describe("how Gemini CLI, Cursor and OpenCode are connected", () => {
  let home: string;
  const quiet = () => {};
  const status = (more: { cursorRunsClaudeHooks?: boolean; cli?: string[] } = {}) =>
    moreAgentStatus({
      userHome: home,
      cli: more.cli ?? cli,
      packageRoot: "/opt/varys",
      platform: "linux",
      ...(more.cursorRunsClaudeHooks === undefined
        ? {}
        : { cursorRunsClaudeHooks: more.cursorRunsClaudeHooks }),
    });

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-status-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("names only the agents that are installed", async () => {
    expect(await status()).toEqual([]);
  });

  it("says connected after setup, missing before, and stale for another copy of Varys", async () => {
    for (const folder of [".gemini", ".cursor", join(".config", "opencode")]) {
      await mkdir(join(home, folder), { recursive: true });
    }
    const files = moreAgentFiles(home);
    expect((await status()).map(({ agent, state }) => [agent, state])).toEqual([
      ["gemini-cli", "missing"],
      ["cursor", "missing"],
      ["opencode", "missing"],
    ]);
    await connectMoreAgents({
      userHome: home,
      cli,
      say: quiet,
      exec: async () => 0,
      packageRoot: "/opt/varys",
      platform: "linux",
    });
    expect(await status()).toEqual([
      { agent: "gemini-cli", state: "connected", file: files.geminiSettings },
      { agent: "cursor", state: "connected", file: files.cursorHooks },
      { agent: "opencode", state: "connected", file: files.openCodePlugin },
    ]);
    // Cursor's own hooks are one too many once Claude Code's run there.
    expect((await status({ cursorRunsClaudeHooks: true }))[1]?.state).toBe("stale");
    const elsewhere = ["/usr/bin/node", "/old/varys/dist/cli/main.js"];
    expect((await status({ cli: elsewhere })).map(({ state }) => state)).toEqual([
      "stale",
      "stale",
      "connected",
    ]);
  });

  it("doesn't count the order of the user's own entries", async () => {
    await mkdir(join(home, ".gemini"));
    const theirs = { matcher: "*", hooks: [{ type: "command", command: "say done" }] };
    const settings = geminiSettingsWith({}, cli) as { hooks: Record<string, unknown[]> };
    settings.hooks.AfterAgent = [theirs, ...(settings.hooks.AfterAgent ?? [])].reverse();
    await writeFile(moreAgentFiles(home).geminiSettings, JSON.stringify(settings));
    expect((await status())[0]?.state).toBe("connected");
  });

  it("can't check a settings file that isn't plain JSON", async () => {
    await mkdir(join(home, ".gemini"));
    await writeFile(moreAgentFiles(home).geminiSettings, "{ // mine\n}");
    expect((await status())[0]?.state).toBe("unreadable");
  });
});

describe("names of agents Varys only hears from", () => {
  it("are said properly in reports and for MCP callers", () => {
    expect(agentLabel("gemini-cli")).toBe("Gemini CLI");
    expect(agentShortLabel("cursor")).toBe("Cursor");
    expect(agentLabel("aider")).toBe("aider");
    expect(askerName("gemini-cli-mcp-client")).toBe("Gemini");
    expect(askerName("cursor-vscode")).toBe("Cursor");
    expect(askerName("opencode")).toBe("OpenCode");
  });

  it("let OpenCode's sessions take the user's words through the inbox its plugin keeps", () => {
    const openCode = findSessionAgent("opencode");
    expect(openCode?.can.deliver).toBe(true);
    expect(openCode?.inboxIn?.({ VARYS_INBOX: "/home/a/.varys/inbox/opencode-s1.sock" })).toBe(
      "/home/a/.varys/inbox/opencode-s1.sock",
    );
    expect(openCode?.inboxIn?.({})).toBeUndefined();
    expect(findSessionAgent("gemini-cli")?.can.deliver).toBe(false);
    expect(openCode?.isProcess?.("/usr/local/bin/opencode")).toBe(true);
  });
});
