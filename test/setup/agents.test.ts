import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import {
  type ConnectableAgent,
  connectAgents,
  disconnectAgents,
  findAgents,
} from "../../src/setup/agents.js";
import { moreAgentFiles } from "../../src/setup/more-agents.js";

describe("the agents setup connects", () => {
  let home: string;
  let execs: string[][];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-agents-"));
    execs = [];
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const status = async (name: string) =>
    name === "claude-code"
      ? { ok: true }
      : {
          ok: false,
          installed: true as const,
          reason: "Codex is not logged in; run `codex login`",
        };

  it("finds each one, ready or not, and what it gets", async () => {
    await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
    const found = await findAgents({ userHome: home, status, platform: "darwin" });
    expect(found).toEqual([
      {
        id: "claude-code",
        label: "Claude Code",
        ready: true,
        installed: true,
        gets: ["tools", "hooks", "skill"],
      },
      {
        id: "codex",
        label: "Codex",
        ready: false,
        installed: true,
        reason: "Codex is not logged in; run `codex login`",
        gets: ["tools", "hooks", "skill"],
      },
      {
        id: "opencode",
        label: "OpenCode",
        ready: true,
        installed: true,
        gets: ["tools", "hooks", "skill"],
      },
      {
        id: "gemini-cli",
        label: "Gemini CLI",
        ready: false,
        installed: false,
        reason: "not installed",
        gets: ["tools", "hooks", "skill"],
      },
      {
        id: "cursor",
        label: "Cursor",
        ready: false,
        installed: false,
        reason: "not installed",
        gets: ["tools", "hooks", "skill"],
      },
    ]);
  });

  it("says OpenCode gets no hooks on Windows, where its plugin can't run", async () => {
    const found = await findAgents({ userHome: home, status, platform: "win32" });
    expect(found.find((agent) => agent.id === "opencode")?.gets).toEqual(["tools", "skill"]);
  });

  it("connects only the agents it is given, though others are installed", async () => {
    for (const folder of [".codex", ".gemini", ".cursor"]) await mkdir(join(home, folder));
    const paths = varysPaths({ VARYS_HOME: join(home, "varys") });
    await mkdir(paths.home, { recursive: true });

    const connected = await connectAgents({
      agents: ["gemini-cli"],
      paths,
      env: {},
      userHome: home,
      exec: async (command, args) => {
        execs.push([command, ...args]);
        return 0;
      },
      cli: ["node", "/opt/varys/cli/main.js"],
      say: () => {},
      skillSource: join(home, "no-skill"),
      packageRoot: home,
      platform: "linux",
    });

    expect(connected).toEqual({ problems: 0, agents: { "gemini-cli": true }, plugin: false });
    const files = moreAgentFiles(home);
    expect(JSON.parse(await readFile(files.geminiSettings, "utf8")).mcpServers.varys).toBeDefined();
    // Cursor and Codex are installed, but nobody asked for them.
    await expect(stat(files.cursorMcp)).rejects.toThrow();
    await expect(stat(join(home, ".codex", "config.toml"))).rejects.toThrow();
    await expect(stat(join(home, ".codex", "hooks.json"))).rejects.toThrow();
    expect(execs).toEqual([]);
  });
});

describe("taking Varys out of agents", () => {
  let home: string;
  let execs: string[][];
  let lines: string[];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-agents-"));
    execs = [];
    lines = [];
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const cli = ["node", "/opt/varys/cli/main.js"];
  const exec = async (command: string, args: string[]) => {
    execs.push([command, ...args]);
    return 0;
  };

  async function connected(agents: ConnectableAgent[]) {
    const source = join(home, "skill");
    await mkdir(join(source, "references"), { recursive: true });
    await writeFile(join(source, "SKILL.md"), "---\nname: varys\n---\n");
    const paths = varysPaths({ VARYS_HOME: join(home, "varys") });
    await mkdir(paths.home, { recursive: true });
    await connectAgents({
      agents,
      paths,
      env: {},
      userHome: home,
      exec,
      cli,
      say: () => {},
      skillSource: source,
      packageRoot: home,
      platform: "linux",
      trustCodex: async () => ({ added: 0, untrusted: 0 }),
    });
    execs = [];
  }

  const disconnect = (agents: ConnectableAgent[], keep: ConnectableAgent[]) =>
    disconnectAgents({ agents, keep, env: {}, userHome: home, exec, say: (l) => lines.push(l) });

  it("takes out Claude Code's plugin and Codex's server and hooks", async () => {
    for (const folder of [".claude", ".codex"]) await mkdir(join(home, folder));
    await connected(["claude-code", "codex"]);
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toContain("varys");

    expect(await disconnect(["claude-code", "codex"], [])).toBe(0);

    expect(execs).toContainEqual([
      "claude",
      "plugin",
      "uninstall",
      "varys@varys",
      "--scope",
      "user",
    ]);
    expect(execs).toContainEqual(["codex", "mcp", "remove", "varys"]);
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).not.toContain("notify");
    expect(JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf8"))).toEqual({});
    expect(lines).toContain(
      "Took Varys out of Claude Code: the Varys plugin, the varys MCP server.",
    );
    await expect(stat(join(home, ".agents", "skills", "varys"))).rejects.toThrow();
  });

  it("keeps the shared skill while another agent still reads it", async () => {
    for (const folder of [".codex", ".gemini"]) await mkdir(join(home, folder));
    await connected(["codex", "gemini-cli"]);
    const skill = join(home, ".agents", "skills", "varys");
    expect((await stat(skill)).isDirectory()).toBe(true);

    await disconnect(["gemini-cli"], ["codex"]);
    expect((await stat(skill)).isDirectory()).toBe(true);
    expect(JSON.parse(await readFile(moreAgentFiles(home).geminiSettings, "utf8"))).toEqual({});

    await disconnect(["codex"], []);
    await expect(stat(skill)).rejects.toThrow();
  });
});
