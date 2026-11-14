import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLabel, agentShortLabel } from "../../src/agents/kinds.js";
import { askerName } from "../../src/mcp/server.js";
import {
  connectMoreAgents,
  cursorHooksWith,
  cursorMcpWith,
  geminiSettingsWith,
  moreAgentFiles,
} from "../../src/setup/more-agents.js";
import { installSkill } from "../../src/setup/setup.js";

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
    await mkdir(join(home, ".gemini"));
    expect(await installSkill(home, source, ["claude-code", "codex"])).toEqual([
      join(home, ".agents", "skills", "varys"),
    ]);
  });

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

describe("names of agents Varys only hears from", () => {
  it("are said properly in reports and for MCP callers", () => {
    expect(agentLabel("gemini-cli")).toBe("Gemini CLI");
    expect(agentShortLabel("cursor")).toBe("Cursor");
    expect(agentLabel("aider")).toBe("aider");
    expect(askerName("gemini-cli-mcp-client")).toBe("Gemini");
    expect(askerName("cursor-vscode")).toBe("Cursor");
  });
});
