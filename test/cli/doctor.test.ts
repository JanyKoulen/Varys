import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../../src/cli/config.js";
import { type DoctorDependencies, doctor, supportsAutoMode } from "../../src/cli/doctor.js";
import { hookLocations, updateHooks } from "../../src/cli/hooks.js";
import { shellRcFile, withoutOldAlias } from "../../src/cli/old-alias.js";
import { entranceRoutine, talkRoutine } from "../../src/cli/starter-routines.js";
import { varysPaths } from "../../src/core/paths.js";

const cli = ["node", "/opt/varys/cli/main.js"];
const help =
  '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "default", "plan")';

describe("doctor", () => {
  let root: string;
  let lines: string[];
  let errors: string[];
  const paths = () => varysPaths({ VARYS_HOME: join(root, "varys") });
  const user = () => join(root, "user");

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-doctor-"));
    lines = [];
    errors = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A finished setup: local voices, one routine and Claude Code hooks. */
  async function healthy(): Promise<void> {
    const { config, memory, routines } = paths();
    await mkdir(routines, { recursive: true });
    await mkdir(memory, { recursive: true });
    await mkdir(join(user(), ".claude"), { recursive: true });
    await writeFile(config, JSON.stringify(defaultConfig("local", "claude-code")));
    await writeFile(join(routines, "talk.md"), talkRoutine);
    await writeFile(join(memory, "profile.md"), "Likes tea.\n");
    await updateHooks({ locations: hookLocations({}, user()), cli, say: () => {} });
  }

  function deps(overrides: Partial<DoctorDependencies> = {}): DoctorDependencies {
    return {
      paths: paths(),
      output: { out: (line) => lines.push(line), err: (line) => errors.push(line) },
      env: { SHELL: "/bin/zsh" },
      userHome: user(),
      cliCommand: cli,
      agentStatus: async (name) =>
        name === "claude-code" ? { ok: true } : { ok: false, reason: "codex was not found" },
      run: async (_command, args) => {
        if (args[0] === "--version") return { code: 0, stdout: "2.1.304 (Claude Code)\n" };
        if (args[0] === "--help") return { code: 0, stdout: `Usage: claude\n${help}\n` };
        return { code: 0, stdout: `varys:\n  Command: node\n  Args: ${cli[1]} mcp\n` };
      },
      sensors: async () => [
        { name: "This computer", connected: true, camera: true, microphone: true },
        { name: "Kitchen phone", connected: true, camera: true, microphone: false },
      ],
      ...overrides,
    };
  }

  it("says what to run when Varys isn't set up", async () => {
    expect(await doctor(deps())).toBe(1);
    expect(errors).toEqual([
      `! Varys isn't set up in ${join(root, "varys")}.`,
      "  Fix: run `varys setup`.",
    ]);
  });

  it("passes a complete setup", async () => {
    await healthy();
    expect(await doctor(deps())).toBe(0);
    expect(errors).toEqual([]);
    expect(lines).toEqual([
      `✓ Config: ${paths().config}`,
      "✓ Claude Code 2.1.304: signed in, auto mode available",
      "✓ Claude Code has the varys MCP server",
      "- Codex: codex was not found (optional)",
      "✓ Claude Code hooks installed",
      "✓ Local voices: no OpenAI key needed",
      "✓ 1 routine OK",
      "- Routine talk: Claude Code on its default model",
      "✓ Profile: 10 of 2000 characters",
      "✓ Camera on: This computer, Kitchen phone",
      "✓ Microphone on: This computer",
      "Everything looks good.",
    ]);
  });

  it("notes the old `claude` alias an older Varys added", async () => {
    await healthy();
    await writeFile(
      join(user(), ".zshrc"),
      "alias claude='claude --dangerously-load-development-channels server:varys'\n",
    );
    expect(await doctor(deps())).toBe(0);
    expect(lines.join("\n")).toContain("still has the `claude` alias an older Varys added");
  });

  it("shows each routine's model and whether a walk-in greets at once", async () => {
    await healthy();
    const { routines } = paths();
    await writeFile(join(routines, "walk-in.md"), entranceRoutine);
    await writeFile(
      join(routines, "hello.md"),
      "---\non: person_entered\nagent: codex\n---\nSay hello.\n",
    );
    expect(await doctor(deps())).toBe(0);
    expect(lines).toContain(
      '- Routine walk-in: Claude Code on haiku, greets at once with "Welcome back"',
    );
    expect(lines).toContain("- Routine hello: Codex on its default model");
    expect(lines.join("\n")).toContain("You hear nothing from hello until the agent finishes");
    expect(lines.join("\n")).not.toContain("You hear nothing from walk-in");
  });

  it("finds pieces that point at another copy of Varys and other problems", async () => {
    await healthy();
    const { memory, routines } = paths();
    await updateHooks({
      locations: hookLocations({}, user()),
      cli: ["node", "/old/varys/main.js"],
      say: () => {},
    });
    await writeFile(join(memory, "profile.md"), "x".repeat(2500));
    await writeFile(join(routines, "broken.md"), "---\non: schedule\n---\nHi\n");

    const problems = await doctor(
      deps({
        run: async (_command, args) => {
          if (args[0] === "--version") return { code: 0, stdout: "1.0.0\n" };
          if (args[0] === "--help") {
            return { code: 0, stdout: '--permission-mode <mode> (choices: "default", "plan")' };
          }
          return { code: 0, stdout: "Args: /old/varys/main.js mcp" };
        },
        sensors: async () => {
          throw new Error("Varys isn't running.");
        },
      }),
    );

    expect(problems).toBe(6);
    expect(errors).toEqual([
      "! Claude Code 1.0.0 can't take messages, so Varys can't pass your words to its sessions.",
      "  Fix: update it to 2.1.224 or later with `claude update`.",
      "! Claude Code 1.0.0 has no auto mode, which spoken requests run in.",
      "  Fix: update it with `claude update`.",
      "! Claude Code's varys MCP server runs /old/varys/main.js, not this copy (/opt/varys/cli/main.js).",
      "  Fix: run `varys setup --skip-models` to point it here.",
      "! Claude Code's hooks run /old/varys/main.js, not this copy (/opt/varys/cli/main.js).",
      "  Fix: run `varys hooks install`.",
      "! 1 routine has problems.",
      "  Fix: run `varys check`.",
      "! The profile is 2500 characters; only the first 2000 reach the agent.",
      `  Fix: shorten ${join(memory, "profile.md")}.`,
    ]);
    expect(lines.join("\n")).toContain("Varys isn't running.");
    expect(lines.at(-1)).toBe("6 problems to fix; see the ! lines.");
  });

  it("asks to reinstall hooks from before permission prompts were asked out loud", async () => {
    await healthy();
    const file = join(user(), ".claude", "settings.json");
    const settings = JSON.parse(await readFile(file, "utf8"));
    delete settings.hooks.PermissionRequest;
    await writeFile(file, JSON.stringify(settings));
    expect(await doctor(deps())).toBe(1);
    expect(errors).toEqual([
      "! Claude Code's hooks are out of date: permission prompts aren't asked out loud.",
      "  Fix: run `varys hooks install`.",
    ]);
  });

  it("reports a missing MCP server, missing hooks, a missing agent and dark sensors", async () => {
    await healthy();
    await updateHooks({ locations: hookLocations({}, user()), say: () => {} });
    const problems = await doctor(
      deps({
        agentStatus: async (name) =>
          name === "codex" ? { ok: true } : { ok: false, reason: "not logged in" },
        run: async () => ({ code: 1, stdout: "" }),
        sensors: async () => [],
      }),
    );
    expect(errors).toEqual([
      "! Claude Code: not logged in",
      "  Fix: install Claude Code from https://code.claude.com, run `claude` once and log in.",
      "! The varys MCP server isn't registered with Codex.",
      "  Fix: run `varys setup --skip-models`.",
      "! No camera is sending to Varys.",
      "  Fix: open the console, pick your devices and click Start camera and microphone.",
      "! No microphone is sending to Varys.",
      "  Fix: open the console, pick your devices and click Start camera and microphone.",
    ]);
    // Codex has no config folder here, so its notification isn't checked.
    expect(problems).toBe(4);
  });

  it("names the copy Codex runs, and explains a notify program Codex already has", async () => {
    await healthy();
    const codexConfig = join(user(), ".codex", "config.toml");
    await mkdir(join(user(), ".codex"), { recursive: true });
    await writeFile(
      codexConfig,
      'notify = ["node", "/Users/a/Varys/dist/cli/main.js", "notify", "--source", "codex"]\n',
    );
    const codex = deps({
      agentStatus: async () => ({ ok: true }),
      run: async (command, args) => {
        if (command === "codex")
          return { code: 0, stdout: "args: /Users/a/Varys/dist/cli/main.js mcp" };
        return (await deps().run?.(command, args)) ?? { code: 1, stdout: "" };
      },
    });
    expect(await doctor(codex)).toBe(2);
    expect(errors).toEqual([
      "! Codex's varys MCP server runs /Users/a/Varys/dist/cli/main.js, not this copy (/opt/varys/cli/main.js).",
      "  Fix: run `varys setup --skip-models` to point it here.",
      "! Codex's notification runs /Users/a/Varys/dist/cli/main.js, not this copy (/opt/varys/cli/main.js).",
      "  Fix: run `varys hooks install`.",
    ]);

    errors = [];
    lines = [];
    await writeFile(codexConfig, 'notify = ["terminal-notifier"]\n');
    expect(await doctor(codex)).toBe(1);
    expect(lines.join("\n")).toContain(
      'Codex already runs its own notify program (notify = ["terminal-notifier"]) and allows only one, ' +
        "so Varys left it as it is and can't hear when Codex finishes. To use Varys's instead, " +
        `replace that line in ${codexConfig} with: notify = ["node", "/opt/varys/cli/main.js", ` +
        '"notify", "--source", "codex"]',
    );
  });

  describe("the OpenAI key", () => {
    async function withOpenAI(apiKey: string): Promise<void> {
      await healthy();
      await writeFile(
        paths().config,
        JSON.stringify({ ...defaultConfig("openai", "claude-code"), openai: { apiKey } }),
      );
    }

    it("asks for a missing key and flags a placeholder", async () => {
      await withOpenAI("");
      expect(await doctor(deps())).toBe(1);
      expect(errors[0]).toBe("! OpenAI voices need an API key.");
      expect(errors[1]).toContain("or set OPENAI_API_KEY");

      errors = [];
      await withOpenAI("sk-...");
      expect(await doctor(deps())).toBe(1);
      expect(errors[0]).toContain('The OpenAI key in "openai.apiKey"');
      expect(errors[0]).toContain("is a placeholder");
    });

    it("checks the key with OpenAI without showing it", async () => {
      await withOpenAI("");
      const checked: string[] = [];
      const env = { SHELL: "/bin/zsh", OPENAI_API_KEY: "sk-test-aaaabbbb" };
      expect(
        await doctor(
          deps({
            env,
            checkKey: async (key) => {
              checked.push(key);
              return { ok: true };
            },
          }),
        ),
      ).toBe(0);
      expect(checked).toEqual(["sk-test-aaaabbbb"]);
      expect(lines).toContain("✓ OpenAI key works (from the OPENAI_API_KEY environment variable)");

      lines = [];
      expect(
        await doctor(
          deps({ env, checkKey: async () => ({ ok: false, rejected: true, detail: "HTTP 401" }) }),
        ),
      ).toBe(1);
      expect(errors.at(-2)).toBe(
        "! OpenAI turned down the key in the OPENAI_API_KEY environment variable (HTTP 401).",
      );

      expect(
        await doctor(
          deps({ env, checkKey: async () => ({ ok: false, rejected: false, detail: "offline" }) }),
        ),
      ).toBe(0);
      expect(lines.join("\n")).not.toContain("aaaabbbb");
    });
  });
});

describe("auto mode support", () => {
  it("reads the permission mode choices from claude --help", () => {
    expect(supportsAutoMode(help)).toBe(true);
    expect(supportsAutoMode('--permission-mode <mode> (choices: "default", "plan")')).toBe(false);
    expect(supportsAutoMode("Usage: claude [options]")).toBeUndefined();
    const wrapped = [
      "  --permission-mode <mode>   Permission mode to use for the session",
      '                             (choices: "acceptEdits", "auto",',
      '                             "dontAsk", "plan")',
      '  --model <model>            e.g. "auto"',
    ].join("\n");
    expect(supportsAutoMode(wrapped)).toBe(true);
    expect(supportsAutoMode(wrapped.replace('"auto",', ""))).toBe(false);
  });
});

describe("shell alias", () => {
  it("finds the shell's startup file", () => {
    expect(shellRcFile({ SHELL: "/bin/zsh" }, "/home/a")).toBe("/home/a/.zshrc");
    expect(shellRcFile({ SHELL: "/bin/zsh", ZDOTDIR: "/z" }, "/home/a")).toBe("/z/.zshrc");
    expect(shellRcFile({ SHELL: "/bin/bash" }, "/home/a", "darwin")).toBe("/home/a/.bash_profile");
    expect(shellRcFile({ SHELL: "/bin/bash" }, "/home/a", "linux")).toBe("/home/a/.bashrc");
    expect(shellRcFile({ SHELL: "/usr/bin/fish" }, "/home/a")).toBeUndefined();
    expect(shellRcFile({}, "/home/a")).toBeUndefined();
  });

  it("takes out only the lines an older Varys added", () => {
    const old = [
      "# Added by varys setup: Claude Code with the Varys channel. Delete both lines to undo.",
      "alias claude='claude --dangerously-load-development-channels server:varys'",
    ].join("\n");
    expect(withoutOldAlias(`export A=1\n${old}\n`)).toBe("export A=1\n");
    const own = "alias claude='claude --model opus'\n# alias claude=x\n";
    expect(withoutOldAlias(own)).toBe(own);
  });
});
