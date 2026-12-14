import { execFile } from "node:child_process";
import {
  access,
  constants,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPluginEnabledIn, varysPluginOn } from "../../src/agents/claude-plugin.js";
import { retryFileName } from "../../src/control/control-protocol.js";
import { isVarysTool, varysToolName } from "../../src/core/varys-tools.js";
import { claudeHookCommand, hookLocations, updateHooks } from "../../src/setup/hooks.js";
import {
  claudePluginId,
  packageRoot,
  parsePluginList,
  pluginFolder,
  sameFolder,
} from "../../src/setup/plugin.js";

const run = promisify(execFile);
// biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code fills in the plugin's folder.
const pluginVarys = "${CLAUDE_PLUGIN_ROOT}/bin/varys";
const root = fileURLToPath(new URL("../../", import.meta.url));

type Json = Record<string, unknown>;
const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8")) as Json;

describe("the Varys plugin for Claude Code", () => {
  it("is listed by this copy's marketplace under the id setup installs", async () => {
    const marketplace = await readJson(join(root, ".claude-plugin", "marketplace.json"));
    const manifest = await readJson(join(root, "plugin", ".claude-plugin", "plugin.json"));
    expect(`${manifest.name}@${marketplace.name}`).toBe(claudePluginId);
    expect(marketplace.plugins).toEqual([
      expect.objectContaining({ name: "varys", source: "./plugin" }),
    ]);
    expect(await sameFolder(packageRoot(), root)).toBe(true);
    expect(await sameFolder(pluginFolder(), join(root, "plugin"))).toBe(true);
    // The skill comes with it, from the plugin's default skills folder.
    await access(join(root, "plugin", "skills", "varys", "SKILL.md"));
  });

  it("runs Varys's MCP server, whose tools a session looks up when it needs them", async () => {
    const manifest = await readJson(join(root, "plugin", ".claude-plugin", "plugin.json"));
    // Not always loaded: every session would carry the tools' descriptions.
    expect(manifest.mcpServers).toEqual({
      varys: { type: "stdio", command: "/bin/sh", args: [pluginVarys, "mcp"] },
    });
  });

  it("has the same hooks setup adds to Claude Code's settings, run through the plugin", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-plugin-"));
    try {
      await mkdir(join(home, ".claude"));
      const cli = ["node", "/varys/main.js"];
      // The plugin is for macOS and Linux: on Windows, setup adds Varys piece by piece.
      const platform = "linux";
      await updateHooks({ locations: hookLocations({}, home), cli, say: () => {}, platform });
      const settings = await readJson(join(home, ".claude", "settings.json"));
      const manifest = await readJson(join(root, "plugin", ".claude-plugin", "plugin.json"));
      const viaSettings = settings.hooks as Record<string, { matcher?: string; hooks: Json[] }[]>;
      const viaPlugin = manifest.hooks as Record<string, { matcher?: string; hooks: Json[] }[]>;
      expect(Object.keys(viaPlugin).sort()).toEqual(Object.keys(viaSettings).sort());
      for (const [event, groups] of Object.entries(viaSettings)) {
        expect(viaPlugin[event]?.length).toBe(groups.length);
        groups.forEach((group, index) => {
          const settingsHook = group.hooks[0] ?? {};
          const pluginGroup = viaPlugin[event]?.[index];
          const pluginHook = pluginGroup?.hooks[0] ?? {};
          // The same tools, timeout, run in the background or not, and Varys command after `varys`.
          expect(pluginGroup?.matcher).toBe(group.matcher);
          expect(pluginHook.timeout).toBe(settingsHook.timeout);
          expect(pluginHook.async).toBe(settingsHook.async);
          expect(pluginHook.command).toBe("/bin/sh");
          const [script, ...args] = pluginHook.args as string[];
          expect(script).toBe(pluginVarys);
          const command =
            event === "PermissionRequest" || event === "PermissionDenied"
              ? `${cli.join(" ")} approve`
              : event === "PreToolUse"
                ? group.matcher === undefined
                  ? `${cli.join(" ")} allowed`
                  : `${cli.join(" ")} allowed --varys-tools`
                : claudeHookCommand(cli, platform).command;
          expect([...cli, ...args].join(" ")).toBe(command);
        });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  describe("its varys command", () => {
    let dir: string;
    let varys: string;

    beforeEach(async () => {
      // A copy of Varys whose main.js only says how it was run.
      dir = await mkdtemp(join(tmpdir(), "varys-bin-"));
      await mkdir(join(dir, "copy", "dist", "cli"), { recursive: true });
      await writeFile(
        join(dir, "copy", "dist", "cli", "main.js"),
        "console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2) }));\n",
      );
      await cp(join(root, "plugin", "bin"), join(dir, "copy", "plugin", "bin"), {
        recursive: true,
      });
      varys = join(dir, "copy", "plugin", "bin", "varys");
      await mkdir(join(dir, "home"));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const varysRun = async (args: string[], env: NodeJS.ProcessEnv) => {
      const { stdout } = await run("/bin/sh", [varys, ...args], { env });
      return JSON.parse(stdout) as { node: string; args: string[] };
    };

    /**
     * A Node that always fails, made here: `/bin/false` is `/usr/bin/false` on a Mac, and a
     * missing one sends the launcher on to whatever Node it finds next.
     */
    const failingNode = async () => {
      const file = join(dir, "failing-node");
      await writeFile(file, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      return file;
    };

    it.skipIf(process.platform === "win32")(
      "is executable, so Claude Code can put it on the PATH",
      async () => {
        await expect(
          access(join(root, "plugin", "bin", "varys"), constants.X_OK),
        ).resolves.toBeUndefined();
      },
    );

    it.skipIf(process.platform === "win32")(
      "runs this copy with the Node that setup ran with, even without a PATH",
      async () => {
        await writeFile(join(dir, "home", "node-path"), `${process.execPath}\n`);
        await writeFile(join(dir, "home", "control.json"), "{}");
        const ran = await varysRun(["notify", "--source", "claude-code"], {
          VARYS_HOME: join(dir, "home"),
          PATH: "/nowhere",
        });
        expect(ran).toEqual({
          node: process.execPath,
          args: ["notify", "--source", "claude-code"],
        });
      },
    );

    it.skipIf(process.platform === "win32")(
      "finds Node on the PATH when the one setup ran with is gone",
      async () => {
        await writeFile(join(dir, "home", "node-path"), "/gone/node\n");
        await mkdir(join(dir, "bin"));
        await symlink(process.execPath, join(dir, "bin", "node"));
        const ran = await varysRun(["mcp"], {
          VARYS_HOME: join(dir, "home"),
          PATH: join(dir, "bin"),
        });
        expect(ran.args).toEqual(["mcp"]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "answers a hook at once while Varys isn't running, without starting Node",
      async () => {
        // A Node that fails: the hook must not get as far as starting it.
        const env = { VARYS_HOME: join(dir, "home"), VARYS_NODE: await failingNode() };
        const { stdout } = await run("/bin/sh", [varys, "notify", "--source", "claude-code"], {
          env,
        });
        expect(stdout.trim()).toBe("{}");
        // Its tools and permission prompts still start Node: here, the one that fails.
        await expect(run("/bin/sh", [varys, "mcp"], { env })).rejects.toMatchObject({ code: 1 });
        await expect(run("/bin/sh", [varys, "approve"], { env })).rejects.toMatchObject({
          code: 1,
        });
      },
    );

    it.skipIf(process.platform === "win32")(
      "answers the hook before every tool call at once, unless a spoken yes waits for its retry",
      async () => {
        const home = join(dir, "home");
        const env = { VARYS_HOME: home, VARYS_NODE: await failingNode() };
        // Varys is running, but no step the user allowed waits.
        await writeFile(join(home, "control.json"), "{}");
        const { stdout } = await run("/bin/sh", [varys, "allowed"], { env });
        expect(stdout.trim()).toBe("{}");
        // One waits: the hook starts Node to ask Varys.
        await writeFile(join(home, retryFileName), "");
        await expect(run("/bin/sh", [varys, "allowed"], { env })).rejects.toMatchObject({
          code: 1,
        });
      },
    );

    it.skipIf(process.platform === "win32")(
      "hands the hook for Varys's own tools to Node, which checks the tool",
      async () => {
        const ran = await varysRun(["allowed", "--varys-tools"], {
          VARYS_HOME: join(dir, "home"),
          VARYS_NODE: process.execPath,
        });
        expect(ran.args).toEqual(["allowed", "--varys-tools"]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "says what to do when this copy isn't built",
      async () => {
        await rm(join(dir, "copy", "dist"), { recursive: true });
        await expect(
          run("/bin/sh", [varys, "mcp"], { env: { VARYS_NODE: process.execPath } }),
        ).rejects.toMatchObject({ stderr: expect.stringContaining("Run `npm install`") });
      },
    );
  });
});

describe("claude plugin list", () => {
  const list = (entries: Json[]) => JSON.stringify(entries, null, 2);

  it("finds the Varys plugin and where sessions read it from", () => {
    expect(
      parsePluginList(
        list([
          { id: "other@market", enabled: true, installPath: "/x" },
          {
            id: "varys@varys",
            enabled: true,
            installPath: "/home/u/.claude/plugins/cache/varys/varys/abc",
            readFromFolder: "/home/u/Varys/plugin",
          },
        ]),
      ),
    ).toEqual({ enabled: true, folder: "/home/u/Varys/plugin", errors: [] });
  });

  it("reports a plugin that is off or fails to load, and none at all", () => {
    expect(
      parsePluginList(
        list([
          { id: "varys@varys", enabled: false, installPath: "/c", errors: ["path not found"] },
        ]),
      ),
    ).toEqual({ enabled: false, folder: "/c", errors: ["path not found"] });
    expect(parsePluginList("[]")).toBeUndefined();
    expect(parsePluginList("No plugins installed.")).toBeUndefined();
  });
});

describe("the plugin in the user's Claude Code settings", () => {
  it("is on only when the settings turn it on", () => {
    expect(varysPluginEnabledIn({ enabledPlugins: { "varys@varys": true } })).toBe(true);
    expect(varysPluginEnabledIn({ enabledPlugins: { "varys@varys": false } })).toBe(false);
    expect(varysPluginEnabledIn({ enabledPlugins: { "other@market": true } })).toBe(false);
    expect(varysPluginEnabledIn({})).toBe(false);
    expect(varysPluginEnabledIn(null)).toBe(false);
  });

  it("is read from settings.json under CLAUDE_CONFIG_DIR, and off without one", async () => {
    const config = await mkdtemp(join(tmpdir(), "varys-claude-config-"));
    try {
      const env = { CLAUDE_CONFIG_DIR: config };
      expect(await varysPluginOn(env)).toBe(false);
      await writeFile(join(config, "settings.json"), "{ not json");
      expect(await varysPluginOn(env)).toBe(false);
      await writeFile(
        join(config, "settings.json"),
        JSON.stringify({ enabledPlugins: { "varys@varys": true } }),
      );
      expect(await varysPluginOn(env)).toBe(true);
    } finally {
      await rm(config, { recursive: true, force: true });
    }
  });
});

describe("Varys's tools", () => {
  it("are known by the name Varys's runs give them and by the plugin's", () => {
    expect(varysToolName("mcp__varys__say")).toBe("say");
    expect(varysToolName("mcp__plugin_varys_varys__look")).toBe("look");
    expect(isVarysTool("mcp__plugin_other_varys__say")).toBe(false);
    expect(isVarysTool("mcp__github__search")).toBe(false);
  });
});
