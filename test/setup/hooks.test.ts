import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeAllowedCommand,
  claudeApproveCommand,
  hookQuote,
} from "../../src/agents/claude-code.js";
import { codexApproveCommand } from "../../src/agents/codex.js";
import type { CodexTrust, WantedCodexHook } from "../../src/agents/codex-hooks.js";
import {
  claudeHookCommand,
  codexHookCommand,
  codexNotifyLine,
  hookLocations,
  hookStatus,
  updateHooks,
} from "../../src/setup/hooks.js";

const cli = ["/usr/bin/node", "/home/user/Varys/dist/cli/main.js"];

describe("agent hooks", () => {
  let home: string;
  let lines: string[];
  /** What trusting Varys's Codex hooks comes to, and what was asked to be trusted. */
  let trust: CodexTrust;
  let trusted: { hooksFile: string; wanted: readonly WantedCodexHook[] }[];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-hooks-"));
    lines = [];
    trust = { unavailable: "codex was not found" };
    trusted = [];
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const locations = () => hookLocations({}, home);
  const trustCodex = async (hooksFile: string, wanted: readonly WantedCodexHook[]) => {
    trusted.push({ hooksFile, wanted });
    return trust;
  };
  const install = () =>
    // A Mac's or Linux's hooks; Windows's are checked on their own below.
    updateHooks({
      locations: locations(),
      cli,
      say: (line) => lines.push(line),
      trustCodex,
      platform: "linux",
    });
  const remove = () => updateHooks({ locations: locations(), say: (line) => lines.push(line) });
  const claudeSettings = async () =>
    JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8"));

  it("builds hook commands that survive spaces in paths", () => {
    expect(
      claudeHookCommand(["/Applications/My Tools/node", "/srv/varys/main.js"], "darwin"),
    ).toEqual({
      command: "'/Applications/My Tools/node' /srv/varys/main.js notify --source claude-code",
    });
    expect(
      claudeApproveCommand(["/Applications/My Tools/node", "/srv/varys/main.js"], "darwin"),
    ).toEqual({
      command: "'/Applications/My Tools/node' /srv/varys/main.js approve",
    });
    // It runs before every tool call: the shell answers alone while no spoken yes waits.
    expect(
      claudeAllowedCommand(["/Applications/My Tools/node", "/srv/varys/main.js"], "darwin"),
    ).toEqual({
      command: `if [ -e "\${VARYS_HOME:-$HOME/.varys}/retry-allowed" ]; then '/Applications/My Tools/node' /srv/varys/main.js allowed; else echo '{}'; fi`,
    });
    expect(codexNotifyLine(["C:\\Program Files\\node.exe", "main.js"])).toBe(
      'notify = ["C:\\\\Program Files\\\\node.exe", "main.js", "notify", "--source", "codex"]',
    );
  });

  it("has Claude Code on Windows start Varys itself, with no shell to read the paths", () => {
    const windows = ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\Ann Lee\\varys\\main.js"];
    expect(claudeHookCommand(windows, "win32")).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Users\\Ann Lee\\varys\\main.js", "notify", "--source", "claude-code"],
    });
    expect(claudeApproveCommand(windows, "win32")).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Users\\Ann Lee\\varys\\main.js", "approve"],
    });
    expect(claudeAllowedCommand(windows, "win32")).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Users\\Ann Lee\\varys\\main.js", "allowed"],
    });
  });

  it.skipIf(process.platform === "win32")(
    "keeps a folder name with $ or a backtick as it is when the shell runs the hook",
    () => {
      const folder = "/Users/me/My $tuff/`echo hi`/it's";
      const { command } = claudeHookCommand(["/bin/echo", `${folder}/main.js`]);
      const ran = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" });
      expect(ran.trim()).toBe(`${folder}/main.js notify --source claude-code`);
    },
  );

  it("keeps double quotes on Windows, which its shell reads", () => {
    expect(hookQuote("C:\\Program Files\\node.exe", "win32")).toBe('"C:\\Program Files\\node.exe"');
  });

  it("does nothing for agents that aren't installed", async () => {
    expect(await install()).toBe(0);
    expect(lines).toEqual([]);
  });

  it("adds Claude Code hooks next to the user's own settings and hooks, once", async () => {
    await mkdir(join(home, ".claude"));
    const own = { type: "command", command: "say done" };
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ model: "sonnet", hooks: { Notification: [{ hooks: [own] }] } }),
    );

    await install();
    await install();

    const settings = await claudeSettings();
    expect(settings.model).toBe("sonnet");
    expect(settings.hooks.Notification).toEqual([
      { hooks: [own] },
      {
        hooks: [
          {
            type: "command",
            command: "/usr/bin/node /home/user/Varys/dist/cli/main.js notify --source claude-code",
            timeout: 5,
          },
        ],
      },
    ]);
    expect(settings.hooks.StopFailure).toHaveLength(1);
    expect(settings.hooks.SessionStart).toHaveLength(1);
    // The user's prompt doesn't wait for Varys to hear of it.
    expect(settings.hooks.UserPromptSubmit[0].hooks[0]).toMatchObject({ async: true });
    expect(settings.hooks.Stop[0].hooks[0]).not.toHaveProperty("async");
    // Permission prompts are asked out loud, with time for two questions and their answers.
    expect(settings.hooks.PermissionRequest).toEqual([
      {
        hooks: [
          {
            type: "command",
            command: "/usr/bin/node /home/user/Varys/dist/cli/main.js approve",
            timeout: 600,
          },
        ],
      },
    ]);
    // So are steps auto mode stopped, and a yes lets the retry through.
    expect(settings.hooks.PermissionDenied).toEqual(settings.hooks.PermissionRequest);
    // Varys's own tools never need asking: a second hook, only for them, lets each run.
    expect(settings.hooks.PreToolUse).toEqual([
      {
        hooks: [
          {
            type: "command",
            ...claudeAllowedCommand(cli, "linux"),
            timeout: 10,
          },
        ],
      },
      {
        matcher: "^mcp__(plugin_varys_)?varys__",
        hooks: [
          {
            type: "command",
            command: "/usr/bin/node /home/user/Varys/dist/cli/main.js allowed --varys-tools",
            timeout: 5,
          },
        ],
      },
    ]);
    expect(lines.at(-1)).toBe("Claude Code hooks: already installed.");
    expect(await hookStatus(locations())).toEqual({
      claude: true,
      codex: false,
      codexHooks: false,
    });
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({ claudeCurrent: true });
  });

  it("on Windows, installs Claude Code hooks as a program and its arguments, and knows them", async () => {
    const windows = ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\Ann Lee\\varys\\main.js"];
    await mkdir(join(home, ".claude"));
    // What an earlier setup put there: a line for the shell, which PowerShell can't run.
    const old = `"${windows[0]}" "${windows[1]}" notify --source claude-code`;
    const own = { type: "command", command: "say done" };
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        hooks: { Notification: [{ hooks: [own] }, { hooks: [{ type: "command", command: old }] }] },
      }),
    );
    const say = (line: string) => lines.push(line);
    const update = () =>
      updateHooks({ locations: locations(), cli: windows, say, platform: "win32" });
    expect(await hookStatus(locations(), windows, "win32")).toMatchObject({
      claude: true,
      claudeCurrent: false,
    });

    await update();
    await update();

    const settings = await claudeSettings();
    expect(settings.hooks.Notification).toEqual([
      { hooks: [own] },
      {
        hooks: [
          {
            type: "command",
            command: windows[0],
            args: [windows[1], "notify", "--source", "claude-code"],
            timeout: 5,
          },
        ],
      },
    ]);
    expect(settings.hooks.PreToolUse[0].hooks[0]).toEqual({
      type: "command",
      command: windows[0],
      args: [windows[1], "allowed"],
      timeout: 10,
    });
    expect(lines.at(-1)).toBe("Claude Code hooks: already installed.");
    const state = await hookStatus(locations(), windows, "win32");
    expect(state).toMatchObject({ claude: true, claudeCurrent: true });
    expect(state).not.toHaveProperty("claudeMissing");
    // Another copy of Varys is named by its own entry point, spaces and all.
    const elsewhere = ["C:\\Program Files\\nodejs\\node.exe", "C:\\Other Copy\\main.js"];
    expect(await hookStatus(locations(), elsewhere, "win32")).toMatchObject({
      claudeCurrent: false,
      claudeRuns: windows[1],
    });

    await updateHooks({ locations: locations(), say, platform: "win32" });
    expect((await claudeSettings()).hooks).toEqual({ Notification: [{ hooks: [own] }] });
  });

  it("removes only its own Claude Code hooks", async () => {
    await mkdir(join(home, ".claude"));
    const own = { type: "command", command: "say done" };
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { Notification: [{ hooks: [own] }] } }),
    );
    await install();
    await remove();

    expect(await claudeSettings()).toEqual({ hooks: { Notification: [{ hooks: [own] }] } });
    expect(await hookStatus(locations())).toEqual({
      claude: false,
      codex: false,
      codexHooks: false,
    });
  });

  it("creates Claude Code settings when there are none and leaves no trace on removal", async () => {
    await mkdir(join(home, ".claude"));
    await install();
    if (process.platform !== "win32") {
      expect((await stat(join(home, ".claude", "settings.json"))).mode & 0o777).toBe(0o600);
    }
    await remove();
    expect(await claudeSettings()).toEqual({});
  });

  it("adds Claude Code hooks to settings saved with a byte order mark", async () => {
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude", "settings.json"), '﻿{ "model": "sonnet" }\n');
    expect(await install()).toBe(0);
    const settings = await claudeSettings();
    expect(settings.model).toBe("sonnet");
    expect(Object.keys(settings.hooks).length).toBeGreaterThan(0);
  });

  it("refuses to touch Claude Code settings it can't parse", async () => {
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude", "settings.json"), "{ not json");
    expect(await install()).toBe(1);
    expect(await readFile(join(home, ".claude", "settings.json"), "utf8")).toBe("{ not json");
    expect((await hookStatus(locations())).claudeUnreadable).toBe("not plain JSON");
    const said = lines.join("\n");
    expect(said).toContain("Could not change the Claude Code hooks.");
    expect(said).toContain("is not valid JSON, on line 1");
    expect(said).toContain("Once that is fixed, run `varys hooks install` again.");
  });

  it("tells hooks of this copy in a folder with a space from another copy's", async () => {
    const spaced = ["/usr/bin/node", "/home/sam/My Apps/varys/dist/cli/main.js"];
    await mkdir(join(home, ".claude"));
    await updateHooks({ locations: locations(), cli: spaced, say: () => {}, platform: "linux" });
    // Set up by this copy before it had the PreToolUse hook.
    const settings = await claudeSettings();
    delete settings.hooks.PreToolUse;
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify(settings));
    const state = await hookStatus(locations(), spaced, "linux");
    expect(state).toMatchObject({ claudeCurrent: false, claudeMissing: ["PreToolUse"] });
    expect(state.claudeRuns).toBeUndefined();
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({
      claudeRuns: "/home/sam/My Apps/varys/dist/cli/main.js",
    });
  });

  it("sets Codex's notify program before any table, once, and removes it again", async () => {
    await mkdir(join(home, ".codex"));
    const config = 'model = "gpt-6"\n\n[mcp_servers.varys]\ncommand = "node"\n';
    await writeFile(join(home, ".codex", "config.toml"), config);

    await install();
    await install();
    const installed = await readFile(join(home, ".codex", "config.toml"), "utf8");
    expect(installed).toBe(`${codexNotifyLine(cli)}\n${config}`);
    expect(await hookStatus(locations())).toEqual({ claude: false, codex: true, codexHooks: true });

    await remove();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(config);
  });

  it("leaves an existing Codex notify program alone", async () => {
    await mkdir(join(home, ".codex"));
    const config = 'notify = ["terminal-notifier"]\n';
    await writeFile(join(home, ".codex", "config.toml"), config);
    await install();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(config);
    expect(lines.join("\n")).toContain("Codex keeps your own notify program");
  });

  it("reads a notify program written over several lines", async () => {
    await mkdir(join(home, ".codex"));
    const config =
      'notify = [\n  "terminal-notifier", # Codex\n  \'-title\',\n  "Codex",\n]\nmodel = "gpt-6"\n';
    await writeFile(join(home, ".codex", "config.toml"), config);
    await install();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(config);
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({
      codex: false,
      codexTaken: "terminal-notifier -title Codex",
    });
  });

  it("knows its own notify program when Codex wrote it over several lines", async () => {
    await mkdir(join(home, ".codex"));
    const old = ["node", "/old/varys/dist/cli/main.js", "notify", "--source", "codex"];
    const lines = old.map((part) => `  ${JSON.stringify(part)},\n`).join("");
    await writeFile(
      join(home, ".codex", "config.toml"),
      `notify = [\n${lines}]\nmodel = "gpt-6"\n`,
    );
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({
      codex: true,
      codexCurrent: false,
      codexRuns: "/old/varys/dist/cli/main.js",
    });
    await install();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(
      `${codexNotifyLine(cli)}\nmodel = "gpt-6"\n`,
    );
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({
      codex: true,
      codexCurrent: true,
    });
    await remove();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe('model = "gpt-6"\n');
  });

  it("follows CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
    expect(
      hookLocations({ CLAUDE_CONFIG_DIR: "/cfg/claude", CODEX_HOME: "/cfg/codex" }, home),
    ).toEqual({
      claudeSettings: join("/cfg/claude", "settings.json"),
      codexConfig: join("/cfg/codex", "config.toml"),
      codexHooks: join("/cfg/codex", "hooks.json"),
    });
  });

  const codexHooks = async () =>
    JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf8"));

  it("adds Codex hooks for a session's start, prompts and end, keeping the user's own", async () => {
    await mkdir(join(home, ".codex"));
    const mine = { type: "command", command: "~/bin/log-prompt", timeout: 2 };
    await writeFile(
      join(home, ".codex", "hooks.json"),
      JSON.stringify({ description: "mine", hooks: { UserPromptSubmit: [{ hooks: [mine] }] } }),
    );
    await install();
    await install();
    const command = codexHookCommand(cli);
    const approve = codexApproveCommand(cli);
    expect(approve).toBe("/usr/bin/node /home/user/Varys/dist/cli/main.js approve --source codex");
    expect(await codexHooks()).toEqual({
      description: "mine",
      hooks: {
        UserPromptSubmit: [
          { hooks: [mine] },
          { hooks: [{ type: "command", command, timeout: 5, async: true }] },
        ],
        SessionStart: [{ hooks: [{ type: "command", command, timeout: 5 }] }],
        SessionEnd: [{ hooks: [{ type: "command", command, timeout: 3 }] }],
        // Asks "Allow?" out loud before Codex shows its own question.
        PermissionRequest: [{ hooks: [{ type: "command", command: approve, timeout: 600 }] }],
      },
    });
    // A turn's end still comes from the notify line, so it isn't reported twice.
    expect((await codexHooks()).hooks.Stop).toBeUndefined();
    expect(lines.join("\n")).toContain("type /hooks in Codex");
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({
      codex: true,
      codexHooks: true,
      codexHooksCurrent: true,
    });
    // Each install trusts exactly the hooks it put in place.
    expect(trusted.at(-1)).toEqual({
      hooksFile: join(home, ".codex", "hooks.json"),
      wanted: [
        { event: "SessionStart", command },
        { event: "UserPromptSubmit", command },
        { event: "SessionEnd", command },
        { event: "PermissionRequest", command: approve },
      ],
    });

    await remove();
    expect(await codexHooks()).toEqual({
      description: "mine",
      hooks: { UserPromptSubmit: [{ hooks: [mine] }] },
    });
  });

  it("trusts its Codex hooks, so Codex runs them without a review in /hooks", async () => {
    await mkdir(join(home, ".codex"));
    trust = { added: 3, untrusted: 0 };
    await install();
    expect(lines).toContain(`Installed the Codex hooks in ${join(home, ".codex", "hooks.json")}.`);
    expect(lines).toContain(
      `Trusted Varys's Codex hooks in ${join(home, ".codex", "config.toml")}, so Codex runs them.`,
    );
    expect(lines.join("\n")).not.toContain("type /hooks");
    // Trusted already: nothing more to say.
    lines = [];
    trust = { added: 0, untrusted: 0 };
    await install();
    expect(lines).toContain("Codex hooks: already installed.");
    expect(lines.join("\n")).not.toContain("Trusted");
    // A hook Codex didn't take, e.g. one from an older Codex, still needs the user's review.
    lines = [];
    trust = { added: 2, untrusted: 1 };
    await install();
    expect(lines).toContain(
      "Codex hooks: already installed. Codex runs them once you trust them: type /hooks in Codex.",
    );
    // Removing asks nothing of Codex.
    const asked = trusted.length;
    await remove();
    expect(trusted).toHaveLength(asked);
  });

  it("hears a Codex turn end from a hook when another notify program holds the line", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(join(home, ".codex", "config.toml"), 'notify = ["terminal-notifier"]\n');
    await install();
    expect((await codexHooks()).hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: codexHookCommand(cli), timeout: 5 }] },
    ]);
    expect(trusted.at(-1)?.wanted).toContainEqual({
      event: "Stop",
      command: codexHookCommand(cli),
    });
    expect(await hookStatus(locations(), cli, "linux")).toMatchObject({ codexHooksCurrent: true });
    // The user's own program goes: the notify line becomes Varys's, and the Stop hook goes.
    await writeFile(join(home, ".codex", "config.toml"), "");
    await install();
    expect((await codexHooks()).hooks.Stop).toBeUndefined();
  });

  it("refuses to touch Codex hooks it can't parse", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(join(home, ".codex", "hooks.json"), "{ not json");
    expect(await install()).toBe(1);
    expect(await readFile(join(home, ".codex", "hooks.json"), "utf8")).toBe("{ not json");
  });

  it("reads only Codex's root keys: a notify inside a table is another setting", async () => {
    await mkdir(join(home, ".codex"));
    const config = '[profiles.work]\nnotify = ["work-notifier"]\n';
    await writeFile(join(home, ".codex", "config.toml"), config);
    await install();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(
      `${codexNotifyLine(cli)}\n${config}`,
    );
    await remove();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(config);
  });

  it("keeps a byte order mark at the very start of Codex's config", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(join(home, ".codex", "config.toml"), '\uFEFFmodel = "gpt-6"\n');
    await install();
    expect(await readFile(join(home, ".codex", "config.toml"), "utf8")).toBe(
      `\uFEFF${codexNotifyLine(cli)}\nmodel = "gpt-6"\n`,
    );
  });

  it("writes a linked settings file where it really is, so the link stays", async () => {
    await mkdir(join(home, ".claude"));
    await mkdir(join(home, "dotfiles"));
    await writeFile(join(home, "dotfiles", "claude.json"), "{}\n");
    await symlink(join(home, "dotfiles", "claude.json"), join(home, ".claude", "settings.json"));
    await install();
    expect((await lstat(join(home, ".claude", "settings.json"))).isSymbolicLink()).toBe(true);
    const saved = JSON.parse(await readFile(join(home, "dotfiles", "claude.json"), "utf8"));
    expect(Object.keys(saved.hooks)).toContain("Stop");
  });
});
