import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultConfig, parseAppConfig, switchLiveToAgent } from "../../src/cli/config.js";
import { parseSetupArgs, type SetupDependencies, setup } from "../../src/cli/setup.js";
import { entranceRoutine, talkRoutine } from "../../src/cli/starter-routines.js";
import { varysPaths } from "../../src/core/paths.js";
import { parseRoutine } from "../../src/routines/routine.js";

describe("setup arguments", () => {
  it("defaults to OpenAI voices, Claude Code, models and registration", () => {
    expect(parseSetupArgs([])).toEqual({
      mode: "openai",
      agent: "claude-code",
      installModels: true,
      register: true,
      alias: "ask",
    });
    expect(parseSetupArgs(["--alias"]).alias).toBe("yes");
    expect(parseSetupArgs(["--no-alias"]).alias).toBe("no");
  });

  it("accepts local voices, Codex and skipping steps", () => {
    expect(
      parseSetupArgs(["--local", "--agent", "codex", "--skip-models", "--skip-register"]),
    ).toEqual({
      mode: "local",
      agent: "codex",
      installModels: false,
      register: false,
      alias: "ask",
    });
    expect(() => parseSetupArgs(["--agent", "hermes"])).toThrow("--agent");
  });
});

describe("config", () => {
  it("writes defaults that parse", () => {
    expect(Object.keys(defaultConfig("openai", "claude-code"))[0]).toBe("openai");
    expect(defaultConfig("local", "codex")).not.toHaveProperty("openai");
    expect(defaultConfig("local", "codex")).toMatchObject({
      voice: { textToSpeech: { provider: "kokoro" }, speechToText: { provider: "parakeet" } },
    });
    expect(parseAppConfig(defaultConfig("openai", "claude-code"))).toEqual({
      agent: {
        default: "claude-code",
        maxRunsPerDay: 100,
        conversationTools: [{ kind: "user" }],
        claudeCode: {},
        codex: {},
      },
      places: { home: { devices: "all", folders: "all" } },
      conversation: { mode: "agent", userName: "the user", idleSeconds: 30 },
    });
    expect(parseAppConfig(defaultConfig("local", "codex")).conversation.mode).toBe("agent");
  });

  it("moves a GPT-Live conversation to one the agent answers, once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "varys-config-"));
    const file = join(dir, "config.json");
    await writeFile(file, JSON.stringify({ conversation: { mode: "live", userName: "User One" } }));
    expect(await switchLiveToAgent(file)).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      conversation: { mode: "agent", userName: "User One" },
    });
    expect(await switchLiveToAgent(file)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects unknown agent settings", () => {
    expect(() => parseAppConfig({ agent: { default: "hermes" } })).toThrow("config.json");
    expect(() => parseAppConfig({ agent: { maxRuns: 5 } })).toThrow();
  });

  it("ships a valid entrance routine", () => {
    const talk = parseRoutine("talk", talkRoutine);
    expect(talk.ok && talk.routine.trigger).toEqual({ on: "user_said" });
    expect(talk.ok && talk.routine.tools).toEqual([
      { kind: "user" },
      { kind: "mcp", server: "varys", tools: ["ask"] },
    ]);
    const result = parseRoutine("walk-in", entranceRoutine);
    expect(result.ok).toBe(true);
    expect(result.ok && result.routine.trigger.on).toBe("person_entered");
    expect(result.ok && result.routine.attachFrame).toEqual({});
    expect(result.ok && result.routine.greeting).toBe("Welcome back");
  });
});

describe("setup", () => {
  let root: string;
  let lines: string[];
  let errors: string[];
  let execs: string[][];
  let installed: string[];
  let verified: number;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-setup-"));
    lines = [];
    errors = [];
    execs = [];
    installed = [];
    verified = 0;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function deps(overrides: Partial<SetupDependencies> = {}): SetupDependencies {
    return {
      paths: varysPaths({ VARYS_HOME: join(root, "varys") }),
      output: { out: (line) => lines.push(line), err: (line) => errors.push(line) },
      env: {},
      userHome: join(root, "user"),
      skillSource: join(root, "skill"),
      cliCommand: ["node", "/opt/varys/cli/main.js"],
      installers: async () => [
        {
          label: "wake word",
          async install(onProgress) {
            onProgress(50, 100);
            onProgress(100, 100);
            installed.push("wake word");
          },
        },
      ],
      exec: async (command, args) => {
        execs.push([command, ...args]);
        return 0;
      },
      agentStatus: async (name) =>
        name === "claude-code" ? { ok: true } : { ok: false, reason: "Codex is not installed" },
      verify: async () => {
        verified += 1;
        return 0;
      },
      ...overrides,
    };
  }

  const options = {
    mode: "openai",
    agent: "claude-code",
    installModels: true,
    register: true,
    alias: "no",
  } as const;

  it("creates the Varys folder, config, routine and agent hookup", async () => {
    await mkdir(join(root, "skill"), { recursive: true });
    await writeFile(join(root, "skill", "SKILL.md"), "---\nname: varys\n---\n");
    await mkdir(join(root, "user", ".claude"), { recursive: true });

    const code = await setup(options, deps());

    expect(code).toBe(0);
    const home = join(root, "varys");
    const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(config.voice.textToSpeech.provider).toBe("openai");
    expect(config.openai).toEqual({ apiKey: "" });
    if (process.platform !== "win32") {
      expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(join(home, "routines", "walk-in.md"), "utf8")).toBe(entranceRoutine);
    expect(await readFile(join(home, "routines", "talk.md"), "utf8")).toBe(talkRoutine);
    expect(await readFile(join(home, "agent", "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(await readFile(join(home, "agent", "memory", "profile.md"), "utf8")).toBe("");
    expect(
      await readFile(join(root, "user", ".claude", "skills", "varys", "SKILL.md"), "utf8"),
    ).toContain("name: varys");
    expect(installed).toEqual(["wake word"]);
    const claude = JSON.parse(
      await readFile(join(root, "user", ".claude", "settings.json"), "utf8"),
    );
    expect(claude.hooks.Notification[0].hooks[0].command).toBe(
      "node /opt/varys/cli/main.js notify --source claude-code",
    );
    expect(execs).toEqual([
      ["claude", "mcp", "remove", "--scope", "user", "varys"],
      [
        "claude",
        "mcp",
        "add",
        "--scope",
        "user",
        "varys",
        "--",
        "node",
        "/opt/varys/cli/main.js",
        "mcp",
      ],
    ]);
    expect(lines).toContain("Codex: Codex is not installed; skipped.");
    expect(errors).toEqual([]);
    expect(verified).toBe(1);
    expect(lines).toContain("Setup finished.");
  });

  it("keeps a profile the agent has written", async () => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.memory, { recursive: true });
    await writeFile(join(paths.memory, "profile.md"), "Likes tea.\n");
    await setup({ ...options, installModels: false, register: false }, deps());
    expect(await readFile(join(paths.memory, "profile.md"), "utf8")).toBe("Likes tea.\n");
  });

  it("adds the key slot to an existing config that uses OpenAI, and not to a local one", async () => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.home, { recursive: true });
    await writeFile(paths.config, JSON.stringify({ agent: { default: "codex" } }));
    await setup({ ...options, installModels: false, register: false }, deps());
    expect(JSON.parse(await readFile(paths.config, "utf8"))).toEqual({
      agent: { default: "codex" },
      openai: { apiKey: "" },
    });
    expect(lines).toContain(
      'Added an empty "openai": { "apiKey": "" } to config.json for your OpenAI key.',
    );

    const local = {
      voice: { textToSpeech: { provider: "kokoro" }, speechToText: { provider: "parakeet" } },
    };
    await writeFile(paths.config, JSON.stringify(local));
    expect(await setup({ ...options, installModels: false, register: false }, deps())).toBe(0);
    expect(JSON.parse(await readFile(paths.config, "utf8"))).toEqual(local);
  });

  it("keeps an existing config and routines", async () => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.routines, { recursive: true });
    await writeFile(paths.config, '{"voice":{"textToSpeech":{"provider":"kokoro"}}}');
    await writeFile(join(paths.routines, "mine.md"), "---\non: person_left\n---\nBye.\n");

    await setup({ ...options, installModels: false, register: false }, deps());

    expect(await readFile(paths.config, "utf8")).toContain("kokoro");
    await expect(stat(join(paths.routines, "walk-in.md"))).rejects.toThrow();
    expect(lines).toContain("Kept the existing config.json.");
    expect(execs).toEqual([]);
  });

  it("reports failed downloads and a missing default agent", async () => {
    const code = await setup(
      { ...options, agent: "codex" },
      deps({
        installers: async () => [
          {
            label: "Parakeet",
            install: async () => {
              throw new Error("HTTP 503");
            },
          },
        ],
        verify: async () => 2,
      }),
    );
    expect(code).toBe(1);
    expect(errors).toEqual(["Could not install Parakeet: HTTP 503"]);
    expect(lines).toContain("Setup finished with 3 problems; see above.");
  });

  describe("the claude alias", () => {
    const zsh = { SHELL: "/bin/zsh" };
    const rc = () => join(root, "user", ".zshrc");
    const fast = { ...options, installModels: false };

    it("adds it after a yes, backing up the shell file", async () => {
      await mkdir(join(root, "user"), { recursive: true });
      await writeFile(rc(), "export PATH=/opt/bin:$PATH");
      const questions: string[] = [];
      await setup(
        { ...fast, alias: "ask" },
        deps({
          env: zsh,
          ask: async (question) => {
            questions.push(question);
            return true;
          },
        }),
      );
      expect(questions[0]).toContain("research preview");
      const text = await readFile(rc(), "utf8");
      expect(text).toContain("export PATH=/opt/bin:$PATH\n\n# Added by varys setup");
      expect(text).toContain(
        "alias claude='claude --dangerously-load-development-channels server:varys'",
      );
      const backup = lines.find((line) => line.startsWith("  Backup: "))?.slice(10) ?? "";
      expect(await readFile(backup, "utf8")).toBe("export PATH=/opt/bin:$PATH");

      // Running setup again doesn't add it twice.
      await setup({ ...fast, alias: "yes" }, deps({ env: zsh }));
      expect(await readFile(rc(), "utf8")).toBe(text);
    });

    it("leaves the shell alone without a yes, or with the user's own alias", async () => {
      await setup({ ...fast, alias: "ask" }, deps({ env: zsh }));
      await expect(stat(rc())).rejects.toThrow();
      expect(lines.join("\n")).toContain("varys setup --alias");

      await mkdir(join(root, "user"), { recursive: true });
      await writeFile(rc(), "alias claude='claude --model opus'\n");
      await setup({ ...fast, alias: "yes" }, deps({ env: zsh }));
      expect(await readFile(rc(), "utf8")).toBe("alias claude='claude --model opus'\n");
      expect(lines.join("\n")).toContain("left it as it is");
    });
  });
});
