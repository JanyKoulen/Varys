import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { defaultConfig, parseAppConfig } from "../../src/setup/config.js";
import { parseSetupArgs, type SetupDependencies, setup } from "../../src/setup/setup.js";
import { starterRoutine } from "../../src/setup/starter-routines.js";

describe("setup arguments", () => {
  it("picks no voices or agent unless typed, and does models and registration", () => {
    expect(parseSetupArgs([])).toEqual({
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
    expect(() => parseSetupArgs(["--agent", "hermes"])).toThrow(
      '--agent must be one of "claude-code", "codex", "none"',
    );
    expect(parseSetupArgs(["--agent", "none"]).agent).toBe("none");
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
        maxUnaskedRunsPerHour: 60,
        conversationTools: [{ kind: "user" }],
        custom: {},
        leftOut: [],
        settings: { "claude-code": {}, codex: {} },
      },
      places: { home: { devices: "all", folders: "all" } },
      conversation: {
        userName: "the user",
        quietSeconds: 180,
        statusSounds: true,
        attention: true,
        onlyYourVoice: true,
        spokenApprovals: true,
        tapes: true,
      },
      macAudio: true,
      computerAudio: {},
      addedDevices: { adapters: [], cameras: [], programs: [], satellites: [], webcams: [] },
      castSpeakers: [],
      findCameras: true,
      findSpeakers: true,
      sounds: { enabled: true },
      speakerOwners: { shared: [], personal: [] },
    });
  });

  it("uses the computer's own audio unless turned off, with devices it may be given", () => {
    expect(parseAppConfig({ computerAudio: false }).computerAudio).toBeUndefined();
    expect(
      parseAppConfig({ computerAudio: { microphone: "alsa_input.usb", noEcho: true } })
        .computerAudio,
    ).toEqual({ microphone: "alsa_input.usb", noEcho: true });
  });

  it("listens for every sound by default and refuses one it doesn't know", () => {
    expect(parseAppConfig({ sounds: { listen: ["doorbell", "smoke_alarm"] } }).sounds).toEqual({
      enabled: true,
      listen: ["doorbell", "smoke_alarm"],
    });
    expect(() => parseAppConfig({ sounds: { listen: ["doorbel"] } })).toThrow(/must be one of/);
  });

  it("rejects an unknown agent", () => {
    expect(() => parseAppConfig({ agent: { default: "hermes" } })).toThrow("config.json");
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
      packageRoot: "/opt/varys",
      platform: "darwin",
      buildMacAudio: async (binDir) => ({ ok: true, path: join(binDir, "varys-audio") }),
      buildWindowsAudio: async (binDir) => ({ ok: true, path: join(binDir, "varys-audio.exe") }),
      ...overrides,
    };
  }

  /** Claude Code as it answers setup: an old varys MCP server is there to remove, or isn't. */
  function plugin({ oldServer = false } = {}) {
    return async (command: string, args: string[]) => {
      execs.push([command, ...args]);
      return args[0] === "mcp" && args[1] === "remove" && !oldServer ? 1 : 0;
    };
  }

  const options = {
    mode: "openai",
    agent: "claude-code",
    installModels: true,
    register: true,
  } as const;

  it("creates the Varys folder, config and routine, and gives Claude Code the plugin", async () => {
    await mkdir(join(root, "skill"), { recursive: true });
    await writeFile(join(root, "skill", "SKILL.md"), "---\nname: varys\n---\n");
    await mkdir(join(root, "user", ".claude"), { recursive: true });
    // Made before setup with the usual mode, as npm or the installer leave it.
    await mkdir(join(root, "varys"), { recursive: true, mode: 0o755 });

    const code = await setup(options, deps({ exec: plugin() }));

    expect(code).toBe(0);
    const home = join(root, "varys");
    if (process.platform !== "win32") expect((await stat(home)).mode & 0o777).toBe(0o700);
    const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    expect(config.voice.textToSpeech.provider).toBe("openai");
    expect(config.openai).toEqual({ apiKey: "" });
    if (process.platform !== "win32") {
      expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600);
    }
    // Only the routine that is on by default: nothing that watches the camera unasked.
    expect(await readdir(join(home, "Varys General", "routines"))).toEqual(["agent-done.md"]);
    expect(await readFile(join(home, "Varys General", "routines", "agent-done.md"), "utf8")).toBe(
      starterRoutine("agent-done").text,
    );
    // Conversations answer "Hey Varys" themselves, so there is no routine for it.
    await expect(stat(join(home, "Varys General", "routines", "talk.md"))).rejects.toThrow();
    expect(await readFile(join(home, "Varys General", "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(await readFile(join(home, "Varys General", "memory", "profile.md"), "utf8")).toBe("");
    expect(installed).toEqual(["wake word"]);
    // The plugin brings the tools, the hooks and the skill: nothing goes into Claude's settings.
    expect(execs).toEqual([
      ["claude", "plugin", "marketplace", "add", "/opt/varys", "--scope", "user"],
      ["claude", "plugin", "install", "varys@varys", "--scope", "user"],
      ["claude", "plugin", "enable", "varys@varys", "--scope", "user"],
      ["claude", "mcp", "remove", "--scope", "user", "varys"],
    ]);
    await expect(stat(join(root, "user", ".claude", "settings.json"))).rejects.toThrow();
    await expect(stat(join(root, "user", ".claude", "skills"))).rejects.toThrow();
    // The plugin's `varys` command finds Node by it when the PATH doesn't.
    expect(await readFile(join(home, "node-path"), "utf8")).toBe(`${process.execPath}\n`);
    expect(lines).toContain(
      `Installed the Varys plugin in Claude Code: its tools, hooks and skill, from ${join("/opt/varys", "plugin")}.`,
    );
    expect(lines).toContain("Codex is not installed; skipped.");
    expect(errors).toEqual([]);
    expect(verified).toBe(1);
    expect(lines).toContain("Setup finished.");
    // A plugin reaches a session only when it starts, and more places are the skill's job.
    expect(lines).toContain(
      "  Restart open Claude Code sessions (quit and reopen the desktop app) to load it.",
    );
    expect(lines.join("\n")).toContain('"help me set up Varys"');
  });

  it("leaves out the agents the user left out", async () => {
    await mkdir(join(root, "varys"), { recursive: true });
    await writeFile(
      join(root, "varys", "config.json"),
      JSON.stringify({ agent: { leftOut: ["claude-code"] } }),
    );
    await setup({ ...options, installModels: false }, deps({ exec: plugin() }));
    expect(execs).toEqual([]);
    expect(lines).toContain(
      "Claude Code: left out, as you picked; `varys setup` in a terminal can add it.",
    );
  });

  it("tries one Codex turn, says what it changed and has the checks go by it", async () => {
    const turns: string[] = [];
    let told: unknown;
    const turn = { kind: "switched", from: "gone", to: "offered" } as const;
    const settleCodex = async () => {
      turns.push("tried");
      return turn;
    };
    await setup(
      { ...options, installModels: false },
      deps({
        agentStatus: async () => ({ ok: true }),
        exec: plugin(),
        settleCodex,
        verify: async (found) => {
          told = found;
          return 0;
        },
      }),
    );
    expect(turns).toEqual(["tried"]);
    expect(lines).toContain(
      "  Your Codex account refused the model gone, so Varys now runs Codex on offered, one it offers.",
    );
    expect(told).toEqual({ codexTurn: turn });

    // Without Codex, no turn.
    turns.length = 0;
    await setup({ ...options, installModels: false }, deps({ exec: plugin(), settleCodex }));
    expect(turns).toEqual([]);
  });

  it("takes out what an earlier setup added to Claude Code piece by piece", async () => {
    const claude = join(root, "user", ".claude");
    const old = "/usr/bin/node /old/varys/dist/cli/main.js";
    const mine = { type: "command", command: "say done" };
    await mkdir(join(claude, "skills", "varys", "references"), { recursive: true });
    await writeFile(join(claude, "skills", "varys", "SKILL.md"), "---\nname: varys\n---\n");
    await mkdir(join(claude, "skills", "mine"), { recursive: true });
    await writeFile(join(claude, "skills", "mine", "SKILL.md"), "---\nname: mine\n---\n");
    await writeFile(
      join(claude, "settings.json"),
      JSON.stringify({
        model: "opus",
        hooks: {
          Stop: [
            { hooks: [mine] },
            { hooks: [{ type: "command", command: `${old} notify --source claude-code` }] },
          ],
          PermissionRequest: [{ hooks: [{ type: "command", command: `${old} approve` }] }],
        },
      }),
    );

    await setup({ ...options, installModels: false }, deps({ exec: plugin({ oldServer: true }) }));

    expect(JSON.parse(await readFile(join(claude, "settings.json"), "utf8"))).toEqual({
      model: "opus",
      hooks: { Stop: [{ hooks: [mine] }] },
    });
    await expect(stat(join(claude, "skills", "varys"))).rejects.toThrow();
    expect(await readFile(join(claude, "skills", "mine", "SKILL.md"), "utf8")).toContain("mine");
    expect(lines).toContain(
      `  Took out what an earlier setup added one by one: the varys MCP server, the hooks in ${join(claude, "settings.json")}, the copy of the skill in ${join(claude, "skills", "varys")}.`,
    );
  });

  it("connects Claude Code piece by piece when the plugin can't be installed", async () => {
    await mkdir(join(root, "skill"), { recursive: true });
    await writeFile(join(root, "skill", "SKILL.md"), "---\nname: varys\n---\n");
    await mkdir(join(root, "user", ".claude"), { recursive: true });

    for (const platform of ["win32", "darwin"] as const) {
      execs = [];
      lines = [];
      const refused = async (command: string, args: string[]) => {
        execs.push([command, ...args]);
        return args[0] === "plugin" ? 1 : 0;
      };
      await setup({ ...options, installModels: false }, deps({ exec: refused, platform }));

      expect(lines).toContain(
        "Couldn't install the Varys plugin in Claude Code; connecting it piece by piece instead.",
      );
      expect(
        await readFile(join(root, "user", ".claude", "skills", "varys", "SKILL.md"), "utf8"),
      ).toContain("name: varys");
      const claude = JSON.parse(
        await readFile(join(root, "user", ".claude", "settings.json"), "utf8"),
      );
      // Windows runs a hook's program with its arguments; elsewhere a shell reads one line.
      expect(claude.hooks.Notification[0].hooks[0]).toMatchObject(
        platform === "win32"
          ? {
              command: "node",
              args: ["/opt/varys/cli/main.js", "notify", "--source", "claude-code"],
            }
          : { command: "node /opt/varys/cli/main.js notify --source claude-code" },
      );
      expect(execs.filter(([, first]) => first === "mcp")).toEqual([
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
          }),
        ],
      ]);
      // Windows doesn't even try: the plugin's command is a shell script.
      expect(execs.some(([, first]) => first === "plugin")).toBe(platform !== "win32");
    }
  });

  it("builds the Mac audio helper during setup, and says how sound works without it", async () => {
    const built: string[] = [];
    await setup(
      { ...options, register: false },
      deps({
        buildMacAudio: async (binDir, log) => {
          built.push(binDir);
          log("building the Mac audio helper (once, about half a minute)…");
          return { ok: true, path: join(binDir, "varys-audio") };
        },
      }),
    );
    expect(built).toEqual([join(root, "varys", "bin")]);
    expect(lines).toContain("  building the Mac audio helper (once, about half a minute)…");
    expect(lines).toContain(
      "Mac audio: ready. Varys hears and speaks through the Mac's own microphone and speakers.",
    );

    lines = [];
    const missing = "the Swift compiler is missing; install it with `xcode-select --install`";
    const code = await setup(
      { ...options, installModels: false, register: false },
      deps({ buildMacAudio: async () => ({ ok: false, reason: missing }) }),
    );
    // Varys works without it, so it isn't a problem to fix.
    expect(code).toBe(0);
    expect(lines).toContain(
      `Mac audio: not built (${missing}). Until it is, Varys hears and speaks through the console page in Chrome; the next \`varys start\` tries again.`,
    );
  });

  it("builds the Windows audio helper during setup, so the first start doesn't wait for it", async () => {
    const built: string[] = [];
    await setup(
      { ...options, installModels: false, register: false },
      deps({
        platform: "win32",
        buildWindowsAudio: async (binDir) => {
          built.push(binDir);
          return { ok: true, path: join(binDir, "varys-audio.exe") };
        },
      }),
    );
    expect(built).toEqual([join(root, "varys", "bin")]);
    expect(lines).toContain(
      "Computer audio: ready. Varys hears and speaks through this computer's own microphone and speakers.",
    );

    lines = [];
    const reason = "the C# compiler that comes with .NET Framework 4 is missing";
    await setup(
      { ...options, installModels: false, register: false },
      deps({ platform: "win32", buildWindowsAudio: async () => ({ ok: false, reason }) }),
    );
    expect(lines).toContain(
      `Computer audio: not built (${reason}). Until it is, Varys hears and speaks through the console page in Chrome; the next \`varys start\` tries again.`,
    );
  });

  it("builds nothing on Windows when the computer's own audio is turned off", async () => {
    let builds = 0;
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.home, { recursive: true });
    await writeFile(paths.config, JSON.stringify({ computerAudio: false }));
    await setup(
      { ...options, installModels: false, register: false },
      deps({
        platform: "win32",
        buildWindowsAudio: async (binDir) => {
          builds += 1;
          return { ok: true, path: join(binDir, "varys-audio.exe") };
        },
      }),
    );
    expect(builds).toBe(0);
    expect(lines.some((line) => line.startsWith("Computer audio:"))).toBe(false);
  });

  it("builds nothing when it isn't a Mac or the Mac's audio is turned off", async () => {
    let builds = 0;
    const buildMacAudio: SetupDependencies["buildMacAudio"] = async (binDir) => {
      builds += 1;
      return { ok: true, path: join(binDir, "varys-audio") };
    };
    await setup(
      { ...options, installModels: false, register: false },
      deps({ platform: "linux", buildMacAudio }),
    );
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    const config = JSON.parse(await readFile(paths.config, "utf8"));
    await writeFile(paths.config, JSON.stringify({ ...config, macAudio: false }));
    await setup({ ...options, installModels: false, register: false }, deps({ buildMacAudio }));
    expect(builds).toBe(0);
    expect(lines.some((line) => line.startsWith("Mac audio:"))).toBe(false);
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
    await setup({ installModels: false, register: false }, deps());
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
    expect(await setup({ installModels: false, register: false }, deps())).toBe(0);
    expect(JSON.parse(await readFile(paths.config, "utf8"))).toEqual(local);

    const elevenlabs = {
      voice: { textToSpeech: { provider: "elevenlabs" }, speechToText: { provider: "parakeet" } },
    };
    await writeFile(paths.config, JSON.stringify(elevenlabs));
    await setup({ installModels: false, register: false }, deps());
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

    await setup({ installModels: false, register: false }, deps());

    expect(await readFile(paths.config, "utf8")).toContain("kokoro");
    await expect(stat(join(paths.routines, "walk-in.md"))).rejects.toThrow();
    expect(lines).toContain("Kept the existing config.json.");
    expect(execs).toEqual([]);
  });

  it("adds no starter routine when Varys runs no agent of its own, which would run it", async () => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await setup({ installModels: false, register: false, agent: "none" }, deps());
    expect(await readdir(paths.routines)).toEqual([]);
    expect(lines.join("\n")).not.toContain("Added the routine");
  });

  it("switches an existing config to local voices and another agent when typed", async () => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    const quiet = { installModels: false, register: false };
    await setup({ ...quiet, mode: "openai", agent: "claude-code" }, deps());
    await setup({ ...quiet, mode: "local", agent: "none" }, deps());

    const config = JSON.parse(await readFile(paths.config, "utf8"));
    expect(config.voice.textToSpeech.provider).toBe("kokoro");
    expect(config.voice.speechToText.provider).toBe("parakeet");
    expect(config.agent.default).toBe("none");
    expect(config.vision.detector.provider).toBe("rf-detr-nano");
    expect(lines).toContain("Switched to local voices, which run on this computer.");

    // Run again without them, it keeps what was picked.
    await setup(quiet, deps());
    expect(JSON.parse(await readFile(paths.config, "utf8"))).toEqual(config);
  });

  it.each([
    ["not JSON", "{bad", /not valid JSON/],
    ["empty", "", /not valid JSON/],
    ["null", "null", /must hold one JSON object, \{ … \}, not null/],
    ["a list", "[]", /not a list/],
    ["a string", '"x"', /not text/],
    ["the wrong shape", '{"agent":5}', /config.json has problems/],
  ])("changes nothing when config.json is %s, and says how to fix it", async (_, text, why) => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.home, { recursive: true });
    await writeFile(paths.config, text);

    const run = setup({ ...options, installModels: false, register: false }, deps());

    await expect(run).rejects.toThrow(why);
    await expect(run).rejects.toThrow(/Setup changed nothing\. Correct .*config\.json/);
    expect(await readFile(paths.config, "utf8")).toBe(text);
    await expect(stat(paths.agent)).rejects.toThrow();
    expect(verified).toBe(0);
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
