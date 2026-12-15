import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import type { CodexTurn } from "../../src/setup/codex-model.js";
import { defaultConfig } from "../../src/setup/config.js";
import { type DoctorDependencies, doctor, supportsAutoMode } from "../../src/setup/doctor.js";
import { hookLocations, updateHooks } from "../../src/setup/hooks.js";
import type { KeyCheck } from "../../src/setup/key-check.js";
import { connectMoreAgents, moreAgentFiles } from "../../src/setup/more-agents.js";
import { starterRoutine } from "../../src/setup/starter-routines.js";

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
    await writeFile(join(routines, "walk-in.md"), starterRoutine("walk-in").text);
    await writeFile(join(memory, "profile.md"), "Likes tea.\n");
    await updateHooks({ locations: hookLocations({}, user()), cli, say: () => {} });
  }

  function deps(overrides: Partial<DoctorDependencies> = {}): DoctorDependencies {
    return {
      paths: paths(),
      output: { out: (line) => lines.push(line), err: (line) => errors.push(line) },
      env: { SHELL: "/bin/zsh" },
      // macOS's own switches belong to whichever terminal runs the tests.
      macSwitch: async () => undefined,
      macMicrophone: async () => undefined,
      userHome: user(),
      cliCommand: cli,
      models: async () => [{ label: "wake word (wake-word)", installed: true }],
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
      places: async () => [
        {
          id: "home",
          name: "Home",
          chosen: { camera: "Kitchen phone" },
          using: {
            microphone: { id: "computer", name: "This computer" },
            camera: { id: "p1", name: "Kitchen phone" },
            speaker: { id: "computer", name: "This computer" },
          },
          options: { microphone: [], camera: [], speaker: [] },
        },
      ],
      agents: async () => [
        {
          id: "a",
          name: "my-app",
          sessionId: "s1",
          state: "waiting",
          socket: "/s/a",
          lastActive: 1,
        },
      ],
      probeInbox: async () => true,
      learned: async () => ({
        voice: { samples: 4, needed: 3, ready: true },
        face: { samples: 5, needed: 3, ready: true },
      }),
      now: () => new Date(2026, 9, 23, 12),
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

  it("checks Gemini CLI, Cursor and OpenCode where they are installed", async () => {
    await healthy();
    for (const folder of [".gemini", ".cursor", join(".config", "opencode")]) {
      await mkdir(join(user(), folder), { recursive: true });
    }
    await connectMoreAgents({
      userHome: user(),
      cli,
      say: () => {},
      cursorRunsClaudeHooks: true,
      exec: async () => 0,
      packageRoot: "/opt/varys",
      platform: "linux",
    });
    await writeFile(moreAgentFiles(user()).openCodePlugin, "// someone else's\n");
    const problems = await doctor(deps({ packageRoot: "/opt/varys", platform: "linux" }));
    expect(lines).toContain("✓ Gemini CLI connected");
    expect(lines).toContain("✓ Cursor connected");
    expect(errors).toContain(
      `! OpenCode's Varys settings in ${moreAgentFiles(user()).openCodePlugin} are out of date or run another copy of Varys.`,
    );
    expect(problems).toBeGreaterThan(0);
  });

  it("doesn't ask for an agent the user left out", async () => {
    await healthy();
    await mkdir(join(user(), ".gemini"), { recursive: true });
    const config = {
      ...defaultConfig("local", "claude-code"),
      agent: { leftOut: ["codex", "gemini-cli"] },
    };
    await writeFile(paths().config, JSON.stringify(config));
    const ready = async () => ({ ok: true });
    expect(await doctor(deps({ agentStatus: ready }))).toBe(0);
    expect(errors).toEqual([]);
    expect(lines).toContain("✓ Codex: signed in");
    expect(lines).toContain(
      "- Codex doesn't get Varys, as you picked in setup; `varys setup` can add it.",
    );
    expect(lines).toContain(
      "- Gemini CLI doesn't get Varys, as you picked in setup; `varys setup` can add it.",
    );
  });

  it("says when Codex doesn't offer the model config.json picks for it", async () => {
    await healthy();
    const config = { ...defaultConfig("local", "claude-code"), agent: { codex: { model: "x-9" } } };
    await writeFile(paths().config, JSON.stringify(config));
    const catalog = (...slugs: string[]) =>
      JSON.stringify({ models: slugs.map((slug) => ({ slug, visibility: "list" })) });
    const withCatalog = (account: string) =>
      deps({
        agentStatus: async () => ({ ok: true }),
        run: async (command, args) => {
          if (command === "codex" && args[0] === "debug") {
            return { code: 0, stdout: args.includes("--bundled") ? catalog("a", "x-9") : account };
          }
          return (await deps().run?.(command, args)) ?? { code: 1, stdout: "" };
        },
      });

    expect(await doctor(withCatalog(catalog("a", "b")))).toBe(1);
    expect(errors).toEqual([
      "! Codex doesn't offer the model x-9 that Varys's config.json sets for it, so Varys's Codex runs fail.",
      `  Fix: set agent.codex.model in ${paths().config} to one it offers, such as a or b, or remove it to use Codex's default.`,
    ]);
    expect(lines).not.toContain("✓ Codex: signed in");

    // Only the catalog Codex ships with, as when signed out or offline: it can't tell.
    errors = [];
    lines = [];
    expect(await doctor(withCatalog(catalog("a", "x-9")))).toBe(0);
    expect(lines).toContain("✓ Codex: signed in");
  });

  it("says when Codex is too old for the model config.json picks for it", async () => {
    await healthy();
    const config = { ...defaultConfig("local", "claude-code"), agent: { codex: { model: "x-9" } } };
    await writeFile(paths().config, JSON.stringify(config));
    const account = JSON.stringify({
      models: [{ slug: "x-9", visibility: "list", minimal_client_version: "0.180.0" }],
    });
    const codex = deps({
      agentStatus: async () => ({ ok: true }),
      run: async (command, args) => {
        if (command === "codex" && args[0] === "--version") {
          return { code: 0, stdout: "codex-cli 0.175.0\n" };
        }
        if (command === "codex" && args[0] === "debug") {
          return {
            code: 0,
            stdout: args.includes("--bundled") ? '{"models":[{"slug":"a"}]}' : account,
          };
        }
        return (await deps().run?.(command, args)) ?? { code: 1, stdout: "" };
      },
    });
    expect(await doctor(codex)).toBe(1);
    expect(errors).toEqual([
      "! Codex 0.175.0 is too old for the model x-9, which needs 0.180.0 or later, so Varys's Codex runs fail.",
      "  Fix: update Codex the way you installed it.",
    ]);
  });

  it("goes by the test turn setup tried in Codex", async () => {
    await healthy();
    const codex = (codexTurn: CodexTurn) =>
      deps({
        agentStatus: async () => ({ ok: true }),
        codexTurn,
        // Codex can't say which models the account offers.
        run: async (command, args) =>
          command === "codex" && args[0] === "debug"
            ? { code: 1, stdout: "" }
            : ((await deps().run?.(command, args)) ?? { code: 1, stdout: "" }),
      });

    expect(await doctor(codex({ kind: "refused" }))).toBe(1);
    expect(errors).toEqual([
      "! Codex is signed in, but your account refused Codex's default model, so Varys's Codex runs fail.",
      `  Fix: in Codex, type /model to see the models your account offers, and set one as agent.codex.model in ${paths().config}.`,
    ]);
    expect(lines.some((line) => line.startsWith("✓ Codex: signed in"))).toBe(false);

    lines = [];
    expect(await doctor(codex({ kind: "switched", from: "a", to: "b" }))).toBe(0);
    expect(lines).toContain("✓ Codex: signed in and answering");

    lines = [];
    expect(await doctor(codex({ kind: "untested", why: "no connection" }))).toBe(0);
    expect(lines).toContain("✓ Codex: signed in");
    expect(lines).toContain(
      "- Codex didn't finish a test turn (no connection), so Varys couldn't check its model.",
    );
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
      "✓ Local models installed (1)",
      "✓ 1 routine OK: walk-in",
      "- walk-in runs with Claude Code on haiku",
      "✓ Profile: 10 of 3500 characters",
      "✓ Knows your voice (4 samples)",
      "✓ Knows your face (5 samples)",
      "✓ Camera on: This computer, Kitchen phone",
      "✓ Microphone on: This computer",
      "✓ Home: microphone This computer (automatic), camera Kitchen phone, speaker This computer (automatic)",
      "✓ Audio: no failed calls or dropouts today",
      "✓ Sessions that take your words: my-app",
      "Everything looks good.",
    ]);
  });

  it("says how far Varys got learning your voice and face, and how to finish now", async () => {
    await healthy();
    expect(
      await doctor(
        deps({
          learned: async () => ({
            voice: { samples: 2, needed: 3, ready: false },
            face: { samples: 0, needed: 3, ready: false },
          }),
        }),
      ),
    ).toBe(0);
    expect(lines).toContain(
      "- Doesn't know your voice yet (2 of 3), so a TV or a guest can get its attention, and anyone nearby can answer its questions. While Varys runs, `varys learn voice` learns it from three sentences.",
    );
    expect(lines).toContain(
      "- Doesn't know your face yet (0 of 3), so it can't tell you from others on camera. While Varys runs, `varys learn face` learns it from a few seconds at the camera.",
    );
  });

  it("says when the Mac's microphone is off for the terminal, unless Varys doesn't use it", async () => {
    await healthy();
    expect(await doctor(deps({ macMicrophone: async () => "denied" }))).toBe(1);
    expect(errors).toEqual([
      "! Mac Microphone: off, so Varys can't hear you through the Mac's own microphone.",
      "  Fix: turn on the app you start Varys from in System Settings > Privacy & Security > Microphone, then start Varys again.",
    ]);

    lines.length = 0;
    const config = JSON.parse(await readFile(paths().config, "utf8"));
    await writeFile(paths().config, JSON.stringify({ ...config, macAudio: false }));
    expect(await doctor(deps({ macMicrophone: async () => "denied" }))).toBe(0);
    expect(lines.some((line) => line.includes("Mac Microphone"))).toBe(false);
  });

  it("says when risky steps aren't asked out loud", async () => {
    await healthy();
    const config = JSON.parse(await readFile(paths().config, "utf8"));
    config.conversation = { ...config.conversation, spokenApprovals: false };
    await writeFile(paths().config, JSON.stringify(config));
    expect(await doctor(deps())).toBe(0);
    expect(lines).toContain(
      "- Varys doesn't ask out loud before a chat does something risky (conversation.spokenApprovals in config.json).",
    );
  });

  it("reads what Varys learned from its files, and says when telling apart is off", async () => {
    await healthy();
    const config = JSON.parse(await readFile(paths().config, "utf8"));
    config.conversation = { ...config.conversation, onlyYourVoice: false };
    config.vision = { ...config.vision, faces: { enabled: false } };
    await writeFile(paths().config, JSON.stringify(config));
    const { learned: _, ...fromFiles } = deps();
    expect(await doctor(fromFiles)).toBe(0);
    expect(lines).toContain(
      "- Telling your voice from others is off (conversation.onlyYourVoice in config.json).",
    );
    expect(lines).toContain("- Telling faces apart is off (vision.faces.enabled in config.json).");

    lines.length = 0;
    await writeFile(paths().config, JSON.stringify(defaultConfig("local", "claude-code")));
    await doctor(fromFiles);
    expect(lines.some((line) => line.startsWith("- Doesn't know your voice yet (0 of 3)"))).toBe(
      true,
    );
  });

  it("checks that an agent added in config.json is ready when it is the default", async () => {
    await healthy();
    const config = JSON.parse(await readFile(paths().config, "utf8"));
    config.agent = {
      default: "aider",
      custom: { aider: { label: "Aider", command: "aider", args: ["--message", "{prompt}"] } },
    };
    await writeFile(paths().config, JSON.stringify(config));
    const missing = deps({
      agentStatus: async (name) =>
        name === "aider" ? { ok: false, reason: "Aider is not installed" } : { ok: true },
    });
    expect(await doctor(missing)).toBeGreaterThan(0);
    expect(errors.slice(0, 2)).toEqual([
      "! Aider: Aider is not installed",
      `  Fix: check agent.custom.aider in ${paths().config}.`,
    ]);
    lines.length = 0;
    errors.length = 0;
    await doctor(deps({ agentStatus: async () => ({ ok: true }) }));
    expect(lines).toContain("✓ Aider: ready");
  });

  /** Claude Code with the Varys plugin, as `claude plugin list --json` and `mcp get` answer. */
  function withPlugin(plugin: Record<string, unknown>, { oldServer = false } = {}) {
    return deps({
      packageRoot: "/opt/varys",
      run: async (_command, args) => {
        if (args[0] === "--version") return { code: 0, stdout: "2.1.304 (Claude Code)\n" };
        if (args[0] === "--help") return { code: 0, stdout: `Usage: claude\n${help}\n` };
        if (args.join(" ") === "plugin list --json") {
          return { code: 0, stdout: JSON.stringify([{ id: "varys@varys", ...plugin }]) };
        }
        return oldServer
          ? { code: 0, stdout: `varys:\n  Args: ${cli[1]} mcp\n` }
          : { code: 1, stdout: "No MCP server found with name: varys" };
      },
    });
  }

  it("passes Claude Code with the Varys plugin, which brings the tools and hooks", async () => {
    await healthy();
    await updateHooks({
      locations: hookLocations({}, user()),
      agents: ["claude-code"],
      say: () => {},
    });
    const plugin = { enabled: true, installPath: "/c", readFromFolder: "/opt/varys/plugin" };
    expect(await doctor(withPlugin(plugin))).toBe(0);
    expect(errors).toEqual([]);
    expect(lines.slice(0, 4)).toEqual([
      `✓ Config: ${paths().config}`,
      "✓ Claude Code 2.1.304: signed in, auto mode available",
      "✓ Claude Code has the Varys plugin: tools, hooks and skill",
      "- Codex: codex was not found (optional)",
    ]);
    expect(lines).not.toContain("✓ Claude Code hooks installed");
  });

  it("finds a plugin that is off, from another copy, or doubled by an earlier setup", async () => {
    await healthy();
    const off = { enabled: false, installPath: "/c", readFromFolder: "/opt/varys/plugin" };
    expect(await doctor(withPlugin(off))).toBeGreaterThan(0);
    expect(errors.slice(0, 2)).toEqual([
      "! The Varys plugin is turned off in Claude Code.",
      "  Fix: run `claude plugin enable varys@varys`.",
    ]);

    errors = [];
    const elsewhere = { enabled: true, installPath: "/c", readFromFolder: "/old/varys/plugin" };
    await doctor(withPlugin(elsewhere, { oldServer: true }));
    expect(errors).toEqual([
      `! Claude Code's Varys plugin comes from /old/varys/plugin, not this copy (${join("/opt/varys", "plugin")}).`,
      "  Fix: run `varys setup --skip-models` to point it here.",
      "! Claude Code also has the varys MCP server an earlier setup added, so Varys's tools are there twice.",
      "  Fix: run `varys setup --skip-models` to take it out.",
      `! Claude Code also has the hooks an earlier setup put in ${join(user(), ".claude", "settings.json")}, so each runs twice.`,
      "  Fix: run `varys setup --skip-models` to take them out.",
    ]);
  });

  it("needs no agent when Varys starts none, and says which routines never run", async () => {
    await healthy();
    const config = JSON.parse(await readFile(paths().config, "utf8"));
    config.agent = { default: "none" };
    await writeFile(paths().config, JSON.stringify(config));
    await writeFile(
      join(paths().routines, "walk-in.md"),
      "---\non: person_entered\n---\nGreet me.\n",
    );
    const noAgents = deps({ agentStatus: async () => ({ ok: false, reason: "not installed" }) });
    expect(await doctor(noAgents)).toBe(0);
    expect(lines).toContain(
      '✓ No agent of its own (agent.default is "none"): your sessions use Varys\'s tools',
    );
    expect(lines).toContain("- Claude Code: not installed (optional)");
    expect(lines).toContain(
      "- Routine walk-in never runs: it names no agent, and Varys starts none. Give it an `agent:` line, or set agent.default in config.json.",
    );
  });

  it("says when config.json turns the voice off, as `varys start` would", async () => {
    await healthy();
    const config = defaultConfig("local", "claude-code");
    const voice = { ...(config.voice as object), textToSpeech: { provider: "kokor" } };
    await writeFile(paths().config, JSON.stringify({ ...config, voice }));
    expect(await doctor(deps())).toBe(1);
    expect(errors.slice(0, 2)).toEqual([
      '! Voice is off: voice.textToSpeech.provider must be one of "openai", "kokoro", "elevenlabs"',
      `  Fix: correct ${paths().config}.`,
    ]);
    expect(lines).not.toContain(`✓ Config: ${paths().config}`);
  });

  it("lists the local models that are missing, with how to get them", async () => {
    await healthy();
    const missing = deps({
      models: async () => [
        { label: "wake word (wake-word)", installed: true },
        { label: "Kokoro voice (kokoro)", installed: false },
      ],
    });
    expect(await doctor(missing)).toBe(1);
    expect(errors).toEqual([
      "! Missing a local model: Kokoro voice (kokoro).",
      "  Fix: run `varys setup` again: it keeps your settings and downloads only what's missing.",
    ]);
  });

  it("notes models Varys fetches itself instead of calling them missing", async () => {
    await healthy();
    const later = deps({
      models: async () => [
        { label: "wake word (wake-word)", installed: true },
        { label: "sound detector (sounds)", installed: false, background: true },
      ],
    });
    expect(await doctor(later)).toBe(0);
    expect(errors).toEqual([]);
    expect(lines).toContain(
      "- Downloaded in the background once Varys runs: sound detector (sounds).",
    );
    expect(lines).toContain("✓ Local models installed (1)");
  });

  it("notes a routine for anything said, which conversations answer now", async () => {
    await healthy();
    await writeFile(join(paths().routines, "talk.md"), "---\non: user_said\n---\nAnswer it.\n");
    expect(await doctor(deps())).toBe(0);
    expect(lines.join("\n")).toContain(
      "talk never runs: conversations answer what you say now. Delete",
    );
  });

  it("shows each routine's model and whether a walk-in greets at once", async () => {
    await healthy();
    const { routines } = paths();
    await writeFile(join(routines, "walk-in.md"), starterRoutine("walk-in").text);
    await writeFile(
      join(routines, "hello.md"),
      "---\non: person_entered\nagent: codex\n---\nSay hello.\n",
    );
    expect(await doctor(deps())).toBe(0);
    expect(lines).toContain("✓ 2 routines OK: hello and walk-in");
    expect(lines).toContain("- walk-in runs with Claude Code on haiku");
    expect(lines).toContain("- hello runs with Codex on its default model");
    expect(lines.join("\n")).toContain(
      `- Tip: hello says nothing until its agent finishes. To be greeted the moment you walk in, add \`greeting: "Welcome back"\` to the top of ${join(routines, "hello.md")}.`,
    );
    expect(lines.join("\n")).not.toContain("Tip: walk-in");
  });

  it("finds pieces that point at another copy of Varys and other problems", async () => {
    await healthy();
    const { memory, routines } = paths();
    await updateHooks({
      locations: hookLocations({}, user()),
      cli: ["node", "/old/varys/main.js"],
      say: () => {},
    });
    await writeFile(join(memory, "profile.md"), "x".repeat(4000));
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
      "! The profile is 4000 characters; only the first 3500 reach the agent.",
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
      "  Fix: run `varys hooks install`, then restart open sessions (quit and reopen the desktop app).",
    ]);
  });

  it("asks to reinstall hooks from before stopped steps were asked out loud", async () => {
    await healthy();
    const file = join(user(), ".claude", "settings.json");
    const settings = JSON.parse(await readFile(file, "utf8"));
    delete settings.hooks.PermissionDenied;
    delete settings.hooks.PreToolUse;
    await writeFile(file, JSON.stringify(settings));
    expect(await doctor(deps())).toBe(1);
    expect(errors[0]).toBe(
      "! Claude Code's hooks are out of date: a step auto mode stopped isn't asked out loud.",
    );
  });

  it("asks to reinstall hooks from before Varys followed every session", async () => {
    await healthy();
    const file = join(user(), ".claude", "settings.json");
    const settings = JSON.parse(await readFile(file, "utf8"));
    delete settings.hooks.SessionStart;
    await writeFile(file, JSON.stringify(settings));
    expect(await doctor(deps())).toBe(1);
    expect(errors[0]).toBe(
      "! Claude Code's hooks are out of date: Varys can't follow every session or pass it your words.",
    );
  });

  it("says when it can't read Claude Code's settings, rather than that hooks are missing", async () => {
    await healthy();
    const file = join(user(), ".claude", "settings.json");
    await writeFile(file, `// mine\n${await readFile(file, "utf8")}`);
    expect(await doctor(deps())).toBe(1);
    expect(errors[0]).toBe(
      `! Varys can't read ${file} (not plain JSON), so it can't check Claude Code's hooks.`,
    );
    expect(errors[1]).toBe("  Fix: make it plain JSON again, then run `varys hooks install`.");
  });

  it("flags a place without a speaker and notes one without a camera", async () => {
    await healthy();
    const problems = await doctor(
      deps({
        places: async () => [
          {
            id: "garage",
            name: "Garage",
            chosen: {},
            using: { microphone: { id: "p2", name: "Garage phone" } },
            options: { microphone: [], camera: [], speaker: [] },
          },
        ],
      }),
    );
    expect(problems).toBe(1);
    expect(errors).toEqual([
      "! Garage has no speaker to use.",
      "  Fix: open the console and pick one under Microphone, camera and speaker, or run `varys use <mic|camera|speaker> <device>`.",
    ]);
    expect(lines).toContain(
      "- Garage has no camera, so routines that watch for people coming and going don't fire there.",
    );
  });

  it("reads today's trace for failed audio calls and dropouts", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "varys-2026-10-23.log"),
      [
        "12:00:01 Kitchen phone: could not set up the audio call: timed out",
        "12:00:09 Kitchen phone lost Varys's audio on the network 2 times (180 ms filled in)",
      ].join("\n"),
    );
    expect(await doctor(deps())).toBe(1);
    expect(errors[0]).toBe("! An audio call to a device failed 1 time today.");
    expect(lines.join("\n")).toContain("Varys's speech broke up 1 time today");
    expect(lines.join("\n")).not.toContain("✓ Audio");
  });

  it("notes Mac audio being off since the last start, not before it", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    const log = join(logs, "varys-2026-10-23.log");
    const off = "  Mac audio is off (building it failed: mac-audio.swift:161: error)";
    await writeFile(log, ["==== Varys started Fri", off, "Varys is running."].join("\n"));
    await doctor(deps());
    expect(lines.join("\n")).toContain("Mac audio is off (building it failed");

    lines.length = 0;
    await writeFile(log, ["==== Varys started Fri", off, "==== Varys started Sat"].join("\n"));
    await doctor(deps());
    expect(lines.join("\n")).not.toContain("Mac audio is off");
  });

  it("notes when Varys can't hear what the Mac plays", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    const line =
      "  Mac audio: other apps are playing but Varys hears none of it: if music or a video is on, " +
      "allow System Audio Recording for your terminal app";
    await writeFile(
      join(logs, "varys-2026-10-23.log"),
      ["==== Varys started Fri", line, "Varys is running."].join("\n"),
    );
    await doctor(deps());
    expect(lines.join("\n")).toContain("allow System Audio Recording for your terminal app");
    expect(lines.join("\n")).toContain("headphones keep them out");
  });

  it("notes the computer's own audio being off on Linux or Windows", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    const off =
      "  Computer audio is off (found neither PulseAudio, PipeWire nor ALSA's tools; install " +
      "pulseaudio-utils or alsa-utils); using the console page in the browser instead";
    await writeFile(
      join(logs, "varys-2026-10-23.log"),
      ["==== Varys started Fri", off, "Varys is running."].join("\n"),
    );
    await doctor(deps());
    expect(lines.join("\n")).toContain("install pulseaudio-utils or alsa-utils");
  });

  it("notes a microphone that sends only silence", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    const silent =
      "  Computer audio: the microphone sends only silence: it may be muted, or Windows keeps " +
      "desktop apps from it (Settings > Privacy & security > Microphone)";
    await writeFile(
      join(logs, "varys-2026-10-23.log"),
      ["==== Varys started Fri", silent, "Varys is running."].join("\n"),
    );
    await doctor(deps());
    expect(lines.join("\n")).toContain("Windows keeps desktop apps from it");
  });

  it("notes the computer's own audio that keeps stopping, until it is back", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    const stopping = "  Computer audio keeps stopping; trying again every minute";
    const log = join(logs, "varys-2026-10-23.log");
    await writeFile(log, ["==== Varys started Fri", stopping].join("\n"));
    await doctor(deps());
    expect(lines.join("\n")).toContain("the sound system is running");
    lines.length = 0;
    await writeFile(
      log,
      ["==== Varys started Fri", stopping, "  Computer audio is back"].join("\n"),
    );
    await doctor(deps());
    expect(lines.join("\n")).not.toContain("keeps stopping");
  });

  it("notes a network camera that sends no picture, until it is back", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "varys-2026-10-23.log"),
      [
        "==== Varys started Fri",
        "  server: Front door: no picture (it didn't accept the user name and password); trying again",
        "  server: Garage: Varys reads this camera with ffmpeg, which isn't installed; install it and start Varys again",
        "  server: Garden: camera on",
        "  server: Garden: lost the picture (nothing for 20 seconds); trying again",
        "  server: Garden: the picture is back",
        "Varys is running.",
      ].join("\n"),
    );
    await doctor(deps());
    const said = lines.join("\n");
    expect(said).toContain("Front door: no picture (it didn't accept the user name and password)");
    expect(said).toContain("`cameras` in config.json");
    expect(said).toContain("sudo apt install ffmpeg");
    expect(said).not.toContain("Garden");
  });

  it("notes a program that gives a device no microphone or camera, until it is back", async () => {
    await healthy();
    const { logs } = paths();
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "varys-2026-10-23.log"),
      [
        "==== Varys started Fri",
        "  server: Kitchen: no microphone (arecord: main:850: audio open error: Device or resource busy); trying again",
        "  server: Porch: rpicam-vid isn't installed, or isn't on the PATH; install it and start Varys again",
        "  server: Desk: microphone on",
        "  server: Desk: lost its microphone (nothing for 20 seconds); trying again",
        "  server: Desk: the microphone is back",
        "Varys is running.",
      ].join("\n"),
    );
    await doctor(deps());
    const said = lines.join("\n");
    expect(said).toContain("Kitchen: no microphone (arecord: main:850");
    expect(said).toContain("Porch: rpicam-vid isn't installed");
    expect(said).toContain("Check its settings with `varys devices`");
    expect(said).not.toContain("Desk");
  });

  it("checks each open session's inbox without writing to it", async () => {
    await healthy();
    const probed: string[] = [];
    expect(
      await doctor(
        deps({
          agents: async () => [
            {
              id: "a",
              name: "api",
              sessionId: "s1",
              state: "working",
              socket: "/s/a",
              lastActive: 1,
            },
            { id: "b", name: "web", sessionId: "s2", state: "idle", socket: "/s/b", lastActive: 1 },
            { id: "c", name: "old", sessionId: "s3", state: "waiting", lastActive: 1 },
            {
              id: "d",
              name: "gone",
              sessionId: "s4",
              state: "ended",
              socket: "/s/d",
              lastActive: 1,
            },
            { id: "e", name: "cx", sessionId: "s5", harness: "codex", lastActive: 1 },
          ],
          probeInbox: async (socket) => {
            probed.push(socket);
            return socket === "/s/a";
          },
        }),
      ),
    ).toBe(0);
    expect(probed).toEqual(["/s/a", "/s/b"]);
    const text = lines.join("\n");
    expect(text).toContain("✓ Sessions that take your words: api");
    expect(text).toContain("- web doesn't answer; the session may have closed.");
    expect(text).toContain("- old can't take messages. Restart it after `varys hooks install`");
    expect(text).not.toContain("gone");
    expect(text).not.toContain("cx");
  });

  it("says when no session is open to check", async () => {
    await healthy();
    expect(await doctor(deps({ agents: async () => [] }))).toBe(0);
    expect(lines.join("\n")).toContain("No Claude Code session is open to check.");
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
      "  Fix: run `varys camera on` for the computer's own camera, or open the console, pick your devices and click Start camera and microphone.",
      "! No microphone is sending to Varys.",
      "  Fix: open the console, pick your devices and click Start camera and microphone.",
    ]);
    // Codex has no config folder here, so its notification isn't checked.
    expect(problems).toBe(4);
  });

  it("asks only for a sign-in when Claude Code is there but signed out", async () => {
    await healthy();
    await doctor(
      deps({
        agentStatus: async (name) =>
          name === "codex"
            ? { ok: true }
            : {
                ok: false,
                installed: true,
                reason: "Claude Code is not logged in; run `claude` and log in",
              },
      }),
    );
    expect(errors.slice(0, 2)).toEqual([
      "! Claude Code is not logged in; run `claude` and log in",
      "  Fix: run `claude` once and log in.",
    ]);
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
    expect(await doctor(codex)).toBe(3);
    expect(errors).toEqual([
      "! Codex's varys MCP server runs /Users/a/Varys/dist/cli/main.js, not this copy (/opt/varys/cli/main.js).",
      "  Fix: run `varys setup --skip-models` to point it here.",
      "! Codex's notification runs /Users/a/Varys/dist/cli/main.js, not this copy (/opt/varys/cli/main.js).",
      "  Fix: run `varys hooks install`.",
      "! Codex's hooks aren't installed, so Varys doesn't see a Codex session until its first turn ends.",
      "  Fix: run `varys hooks install`.",
    ]);

    errors = [];
    lines = [];
    await writeFile(codexConfig, 'notify = ["terminal-notifier"]\n');
    expect(await doctor(codex)).toBe(2);
    expect(lines.join("\n")).toContain(
      "Codex keeps your own notify program (terminal-notifier); Varys hears when a Codex turn " +
        "ends from its hook instead.",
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
      expect(errors[0]).toBe("! OpenAI needs an API key.");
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
            checkKey: async (service, key) => {
              checked.push(`${service.service}: ${key}`);
              return { ok: true };
            },
          }),
        ),
      ).toBe(0);
      expect(checked).toEqual(["openai: sk-test-aaaabbbb"]);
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

describe("a cloud voice's key", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-doctor-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("says where the key is, or where it goes", async () => {
    const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
    await mkdir(paths.routines, { recursive: true });
    const voice = {
      textToSpeech: { provider: "elevenlabs" },
      speechToText: { provider: "parakeet" },
    };
    const checked: string[] = [];
    const run = async (
      config: unknown,
      env: NodeJS.ProcessEnv = {},
      answer: KeyCheck = { ok: true },
    ) => {
      await writeFile(paths.config, JSON.stringify(config));
      const lines: string[] = [];
      const errors: string[] = [];
      await doctor({
        paths,
        output: { out: (line) => lines.push(line), err: (line) => errors.push(line) },
        env,
        userHome: join(root, "user"),
        cliCommand: cli,
        models: async () => [],
        agentStatus: async () => ({ ok: false, reason: "not here" }),
        run: async () => ({ code: 1, stdout: "" }),
        sensors: async () => [],
        places: async () => [],
        agents: async () => [],
        checkKey: async (service, key) => {
          checked.push(`${service.service}: ${key}`);
          return answer;
        },
      });
      return { lines, errors };
    };

    const missing = await run({ voice, elevenlabs: { apiKey: "" } });
    expect(missing.errors).toContain("! ElevenLabs needs an API key.");
    expect(missing.lines.join("\n")).not.toContain("Local voices");

    const found = await run({ voice }, { ELEVENLABS_API_KEY: "test-elevenlabs-key" });
    expect(found.lines).toContain(
      "✓ ElevenLabs key works (from the ELEVENLABS_API_KEY environment variable)",
    );
    expect(checked).toEqual(["elevenlabs: test-elevenlabs-key"]);

    const turnedDown = await run(
      { voice },
      { ELEVENLABS_API_KEY: "test-elevenlabs-key" },
      {
        ok: false,
        rejected: true,
        detail: "HTTP 401",
      },
    );
    expect(turnedDown.errors).toContain(
      "! ElevenLabs turned down the key in the ELEVENLABS_API_KEY environment variable (HTTP 401).",
    );
    expect(found.lines.join("\n")).not.toContain("test-elevenlabs-key");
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
