import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultConfig, parseAppConfig } from "../../src/cli/config.js";
import { parseSetupArgs, type SetupDependencies, setup } from "../../src/cli/setup.js";
import { entranceRoutine } from "../../src/cli/starter-routines.js";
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
        custom: {},
        settings: { "claude-code": {}, codex: {} },
      },
      places: { home: { devices: "all", folders: "all" } },
      conversation: {
        userName: "the user",
        quietSeconds: 180,
        attention: true,
        onlyYourVoice: true,
      },
      macAudio: true,
      computerAudio: {},
      sounds: { enabled: true },
    });
  });

  it("uses the computer's own audio unless turned off, with devices it may be given", () => {
    expect(parseAppConfig({ computerAudio: false }).computerAudio).toBeUndefined();
    expect(
      parseAppConfig({ computerAudio: { microphone: "alsa_input.usb", noEcho: true } })
        .computerAudio,
    ).toEqual({ microphone: "alsa_input.usb", noEcho: true });
    expect(() => parseAppConfig({ computerAudio: { mic: "x" } })).toThrow(/config.json/);
  });

  it("listens for every sound by default and refuses one it doesn't know", () => {
    expect(parseAppConfig({ sounds: { listen: ["doorbell", "smoke_alarm"] } }).sounds).toEqual({
      enabled: true,
      listen: ["doorbell", "smoke_alarm"],
    });
    expect(() => parseAppConfig({ sounds: { listen: ["doorbel"] } })).toThrow(/must be one of/);
  });

  it("drops the old conversation mode, since there is one way to talk now", () => {
    for (const mode of ["agent", "command", "live"]) {
      expect(parseAppConfig({ conversation: { mode, userName: "Sam" } }).conversation).toEqual({
        userName: "Sam",
        quietSeconds: 180,
        attention: true,
        onlyYourVoice: true,
      });
    }
  });

  it("drops the old 30 second idle time, since conversations now stay open for minutes", () => {
    expect(parseAppConfig({ conversation: { idleSeconds: 30 } }).conversation).toEqual({
      userName: "the user",
      quietSeconds: 180,
      attention: true,
      onlyYourVoice: true,
    });
  });

  it("rejects unknown agent settings", () => {
    expect(() => parseAppConfig({ agent: { default: "hermes" } })).toThrow("config.json");
    expect(() => parseAppConfig({ agent: { maxRuns: 5 } })).toThrow();
  });

  it("ships a valid entrance routine", () => {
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
          background: false,
          bytes: 100,
          async install(onProgress) {
            onProgress(50, 100);
            onProgress(100, 100);
            installed.push("wake word");
          },
          installed: async () => installed.includes("wake word"),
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
    expect(await readFile(join(home, "Varys General", "routines", "walk-in.md"), "utf8")).toBe(
      entranceRoutine,
    );
    // Conversations answer "Hey Varys" themselves, so there is no routine for it.
    await expect(stat(join(home, "Varys General", "routines", "talk.md"))).rejects.toThrow();
    expect(await readFile(join(home, "Varys General", "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(await readFile(join(home, "Varys General", "memory", "profile.md"), "utf8")).toBe("");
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
        "add-json",
        "--scope",
        "user",
        "varys",
        JSON.stringify({
          type: "stdio",
          command: "node",
          args: ["/opt/varys/cli/main.js", "mcp"],
          alwaysLoad: true,
        }),
      ],
    ]);
    expect(lines).toContain("Codex: Codex is not installed; skipped.");
    expect(errors).toEqual([]);
    expect(verified).toBe(1);
    expect(lines).toContain("Setup finished.");
    // New hooks reach a session only when it starts, and more places are the skill's job.
    expect(lines).toContain(
      "  Restart open Claude Code sessions (quit and reopen the desktop app) to load them.",
    );
    expect(lines.join("\n")).toContain('"help me set up Varys"');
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

    const elevenlabs = {
      voice: { textToSpeech: { provider: "elevenlabs" }, speechToText: { provider: "parakeet" } },
    };
    await writeFile(paths.config, JSON.stringify(elevenlabs));
    await setup({ ...options, installModels: false, register: false }, deps());
    expect(JSON.parse(await readFile(paths.config, "utf8"))).toEqual({
      ...elevenlabs,
      elevenlabs: { apiKey: "" },
    });
    expect(lines).toContain(
      'Added an empty "elevenlabs": { "apiKey": "" } to config.json for your ElevenLabs key.',
    );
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

  it("leaves models Varys fetches itself for after start", async () => {
    const fetched: string[] = [];
    const model = (label: string, background: boolean) => ({
      label,
      background,
      bytes: 100,
      install: async () => {
        fetched.push(label);
      },
      installed: async () => fetched.includes(label),
    });
    await setup(
      options,
      deps({
        installers: async () => [
          model("wake word (wake-word)", false),
          model("sound detector (sounds)", true),
          model("face recognition (face-detector-yunet)", true),
          model("face recognition (face-embedder-sface)", true),
        ],
      }),
    );
    expect(fetched).toEqual(["wake word (wake-word)"]);
    expect(lines).toContain(
      "Varys downloads the sound detector and face recognition itself once it runs.",
    );
  });

  it("reports failed downloads and a missing default agent", async () => {
    const code = await setup(
      { ...options, agent: "codex" },
      deps({
        installers: async () => [
          {
            label: "Parakeet",
            background: false,
            bytes: 100,
            install: async () => {
              throw new Error("HTTP 503");
            },
            installed: async () => false,
          },
        ],
        verify: async () => 2,
      }),
    );
    expect(code).toBe(1);
    expect(errors).toEqual(["Could not install Parakeet: HTTP 503"]);
    expect(lines).toContain("Setup finished with 2 problems; see above.");
  });
});
