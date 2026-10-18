import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultConfig, parseAppConfig } from "../../src/cli/config.js";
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
    });
  });

  it("accepts local voices, Codex and skipping steps", () => {
    expect(
      parseSetupArgs(["--local", "--agent", "codex", "--skip-models", "--skip-register"]),
    ).toEqual({
      mode: "local",
      agent: "codex",
      installModels: false,
      register: false,
    });
    expect(() => parseSetupArgs(["--agent", "hermes"])).toThrow("--agent");
  });
});

describe("config", () => {
  it("writes defaults that parse", () => {
    expect(defaultConfig("local", "codex")).toMatchObject({
      voice: { textToSpeech: { provider: "kokoro" }, speechToText: { provider: "parakeet" } },
    });
    expect(parseAppConfig(defaultConfig("openai", "claude-code"))).toEqual({
      agent: {
        default: "claude-code",
        maxRunsPerDay: 100,
        conversationTools: [{ kind: "read" }, { kind: "web" }],
        claudeCode: {},
        codex: {},
      },
      devices: {},
      conversation: { mode: "command", userName: "the user", idleSeconds: 30 },
    });
  });

  it("rejects unknown agent settings", () => {
    expect(() => parseAppConfig({ agent: { default: "hermes" } })).toThrow("config.json");
    expect(() => parseAppConfig({ agent: { maxRuns: 5 } })).toThrow();
  });

  it("ships a valid entrance routine", () => {
    const talk = parseRoutine("talk", talkRoutine);
    expect(talk.ok && talk.routine.trigger).toEqual({ on: "user_said" });
    expect(talk.ok && talk.routine.tools).toEqual([{ kind: "read" }, { kind: "web" }]);
    const result = parseRoutine("walk-in", entranceRoutine);
    expect(result.ok).toBe(true);
    expect(result.ok && result.routine.trigger.on).toBe("person_entered");
    expect(result.ok && result.routine.attachFrame).toEqual({});
  });
});

describe("setup", () => {
  let root: string;
  let lines: string[];
  let errors: string[];
  let execs: string[][];
  let installed: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-setup-"));
    lines = [];
    errors = [];
    execs = [];
    installed = [];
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
      ...overrides,
    };
  }

  const options = {
    mode: "openai",
    agent: "claude-code",
    installModels: true,
    register: true,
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
    if (process.platform !== "win32") {
      expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(join(home, "routines", "walk-in.md"), "utf8")).toBe(entranceRoutine);
    expect(await readFile(join(home, "routines", "talk.md"), "utf8")).toBe(talkRoutine);
    expect(await readFile(join(home, "agent", "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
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
    expect(lines.join("\n")).toContain("OPENAI_API_KEY");
    expect(lines.join("\n")).toContain("Codex: Codex is not installed");
    expect(errors).toEqual([]);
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

  it("doesn't ask for a key in local mode or when one is set", async () => {
    await setup({ ...options, mode: "local", installModels: false }, deps());
    expect(lines.join("\n")).not.toContain("OPENAI_API_KEY");
    lines = [];
    await rm(join(root, "varys"), { recursive: true });
    await setup({ ...options, installModels: false }, deps({ env: { OPENAI_API_KEY: "set" } }));
    expect(lines.join("\n")).not.toContain("OPENAI_API_KEY");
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
      }),
    );
    expect(code).toBe(1);
    expect(errors).toEqual([
      "Could not install Parakeet: HTTP 503",
      "Codex: Codex is not installed",
    ]);
    expect(lines.at(-1)).toContain("2 problems");
  });
});
