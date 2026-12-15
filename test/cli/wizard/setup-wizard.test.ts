import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { access, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isFirstRun } from "../../../src/cli/wizard/first-run.js";
import { type Prompter, skipped, WizardCancelled } from "../../../src/cli/wizard/prompts.js";
import {
  runSetupPart,
  runSetupWizard,
  type WizardDependencies,
} from "../../../src/cli/wizard/setup-wizard.js";
import type { TryItDependencies } from "../../../src/cli/wizard/try-it.js";
import type { ViewState } from "../../../src/control/control-protocol.js";
import { varysPaths } from "../../../src/core/paths.js";
import type { KeyCheck } from "../../../src/setup/key-check.js";
import type { ModelInstaller } from "../../../src/setup/models.js";
import { scripted as fakeTerminal, fakeVarys } from "./fake-varys.js";

/** Answers the wizard's questions in order and keeps what it showed. */
function scripted(answers: unknown[]) {
  const shown: string[] = [];
  const next = (kind: string, question: string) => {
    shown.push(`? ${question}`);
    if (answers.length === 0) throw new Error(`No answer left for ${kind} "${question}"`);
    return answers.shift();
  };
  const prompter: Prompter = {
    paint: (text) => text,
    say: (text) => shown.push(text),
    done: (text) => shown.push(`✓ ${text}`),
    problem: (text) => shown.push(`! ${text}`),
    note: (text) => shown.push(`- ${text}`),
    intro: (text) => shown.push(`┌ ${text}`),
    outro: (text) => shown.push(`└ ${text}`),
    heading: (text, step) => shown.push(step === undefined ? `# ${text}` : `# ${text} (${step})`),
    // An answer may name a choice by its label.
    select: async (question, choices) => {
      const answer = next("select", question || choices.map((choice) => choice.label).join("/"));
      return (choices.find((choice) => choice.label === answer)?.value ?? answer) as never;
    },
    // The routines question comes last: a test that doesn't answer it with a list or Esc keeps
    // the routines as they are.
    multiSelect: async (question, choices) =>
      Array.isArray(answers[0]) || answers[0] === skipped
        ? (next(
            "multiSelect",
            question || choices.map((choice) => choice.label).join("/"),
          ) as never)
        : skipped,
    toggles: async ({ rows }) => {
      for (const row of rows()) shown.push(`${row.label}: ${row.status}`);
    },
    secret: async (question) => next("secret", question) as string,
    // Getting to know the user comes last: a test that doesn't answer it with text or Esc skips it.
    text: async (question) =>
      typeof answers[0] === "string" || answers[0] === skipped
        ? (next("text", question) as string)
        : skipped,
    enter: async (question) => next("enter", question) as boolean,
    wait: async (text, task) => {
      shown.push(`… ${text}`);
      return task(new AbortController().signal);
    },
    progress: () => ({ update: () => {}, end: (text) => shown.push(`✓ ${text}`) }),
    close: () => {},
  };
  return { prompter, shown };
}

describe("setup wizard", () => {
  let root: string;
  let installed: string[];
  let execs: string[][];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-wizard-"));
    await mkdir(join(root, "user", ".claude"), { recursive: true });
    installed = [];
    execs = [];
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const model = (label: string, background = false): ModelInstaller => ({
    label,
    background,
    bytes: 1_000_000,
    install: async () => {
      installed.push(label);
    },
    installed: async () => installed.includes(label),
  });

  function deps(
    prompter: Prompter,
    overrides: Partial<WizardDependencies> & { claude?: boolean; check?: KeyCheck } = {},
  ): WizardDependencies {
    return {
      paths: varysPaths({ VARYS_HOME: join(root, "varys") }),
      env: {},
      prompter,
      userHome: join(root, "user"),
      skillSource: join(root, "no-skill"),
      cliCommand: ["node", "/opt/varys/cli/main.js"],
      agentStatus: async (name) =>
        name === "claude-code" && overrides.claude !== false
          ? { ok: true }
          : { ok: false, reason: `${name} is not installed` },
      exec: async (command, args) => {
        execs.push([command, ...args]);
        return 0;
      },
      settleCodex: async () => ({ kind: "answered" }),
      installers: async (config) => {
        const voice = (config as { voice?: { textToSpeech?: { provider?: string } } }).voice;
        return [
          model("wake word"),
          ...(voice?.textToSpeech?.provider === "kokoro" ? [model("Kokoro voice")] : []),
          model("sound detector", true),
        ];
      },
      checkKey: async () => overrides.check ?? { ok: true },
      verify: async () => 0,
      varysCommand: async () => undefined,
      findSpeakers: async () => [],
      platform: "linux",
      // Not the computer's own audio helper, built for real on a Mac or Windows.
      buildMacAudio: async (binDir) => ({ ok: true, path: join(binDir, "varys-audio") }),
      buildWindowsAudio: async (binDir) => ({ ok: true, path: join(binDir, "varys-audio.exe") }),
      macSwitches: {
        check: async () => true,
        ask: async () => true,
        microphone: async () => "allowed",
        askMicrophone: async () => true,
        openPage: async () => {},
      },
      ...overrides,
    };
  }

  const config = async () =>
    JSON.parse(await readFile(join(root, "varys", "config.json"), "utf8")) as Record<
      string,
      Record<string, unknown>
    >;

  it("connects Claude Code, keeps a working key from the environment and saves the name", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "OpenAI", "Alex"]);
    const { code } = await runSetupWizard({
      ...deps(prompter),
      env: { OPENAI_API_KEY: "sk-real-key" },
    });
    expect(code).toBe(0);
    expect(shown).toContain(
      "✓ Claude Code is connected: its chats can talk to you out loud through Varys (the Varys plugin)",
    );
    expect(shown).toContain(
      "✓ Your OpenAI key works (from the OPENAI_API_KEY environment variable)",
    );
    expect(shown).toContain("✓ Varys will call you Alex");
    expect(execs).toContainEqual(["claude", "plugin", "install", "varys@varys", "--scope", "user"]);
    // Sounds wait for Varys to start.
    expect(installed).toEqual(["wake word"]);
    const saved = await config();
    expect(saved.conversation?.userName).toBe("Alex");
    // The key stays where it was.
    expect(saved.openai?.apiKey).toBe("");
  });

  it("runs Varys's own work on Codex on a computer with Codex and no Claude Code", async () => {
    const { prompter, shown } = scripted(["Quick", "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(
      deps(prompter, {
        agentStatus: async (name) =>
          name === "codex" ? { ok: true } : { ok: false, reason: `${name} is not installed` },
      }),
    );
    expect(shown).toContain("✓ Varys runs what you ask it out loud on Codex");
    expect((await config()).agent?.default).toBe("codex");
  });

  it("says how to run varys at the end when this terminal has no varys command", async () => {
    const { prompter, shown } = scripted(["Quick", "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(
      deps(prompter, {
        packageRoot: join(root, "user", "Varys"),
        varysCommand: async () => "clone",
      }),
    );
    const end = shown.slice(shown.indexOf("# Varys is ready, Sam"));
    expect(end[1]).toBe(
      `- This terminal has no \`varys\` command: type \`npx varys\` in ${join("~", "Varys")} wherever this says \`varys\`, or run ./install.sh there to add the command.`,
    );
  });

  it("says to link the command on Windows, which has no install.sh", async () => {
    const { prompter, shown } = scripted(["Quick", "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(
      deps(prompter, {
        platform: "win32",
        packageRoot: join(root, "user", "Varys"),
        varysCommand: async () => "clone",
      }),
    );
    expect(shown.join("\n")).toContain("or run install.cmd there to add the command.");
  });

  it("says nothing of it when the terminal has the varys command", async () => {
    const { prompter, shown } = scripted(["Quick", "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(deps(prompter, { varysCommand: async () => undefined }));
    expect(shown.join("\n")).not.toContain("npx varys");
  });

  it("keeps Claude Code as Varys's own agent when it is there", async () => {
    const { prompter, shown } = scripted(["Quick", "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(deps(prompter));
    expect(shown.some((line) => line.includes("Varys runs what you ask"))).toBe(false);
    expect((await config()).agent?.default).toBe("claude-code");
  });

  it("says first what it will do and what it downloads, then asks Quick or Custom", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "sk-good", "OpenAI", "Sam"]);
    await runSetupWizard(deps(prompter));
    const plan = shown.slice(0, shown.indexOf("# How do you want to set up?"));
    expect(plan[0]).toBe("┌ eyes, ears and a voice for your coding agent");
    expect(plan).toContain("· connect Varys to the coding agents on this computer");
    expect(plan).toContain(
      `· keep your routines and Varys's chats in ${join(root, "varys", "Varys General")}, a folder you can open`,
    );
    // Only what setup itself waits for: the sound detector comes once Varys starts.
    expect(plan).toContain(
      '· set up how Varys speaks and listens, and download 1 MB so it hears "Hey Varys" and sees you',
    );
    expect(plan.join("\n")).not.toContain("Mac");
    expect(shown).toContain("? Quick/Custom");
  });

  it("lists what it found before it asks anything else", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "OpenAI", "Sam"]);
    await runSetupWizard({
      ...deps(prompter),
      env: { OPENAI_API_KEY: "sk-real-key", ELEVENLABS_API_KEY: "el-key" },
    });
    const start = shown.indexOf("# Found on this computer (step 1 of 7)");
    const found = shown.slice(
      start + 1,
      shown.indexOf("# Which of your agents get Varys? (step 2 of 7)"),
    );
    expect(start).toBeGreaterThan(-1);
    expect(found).toContain("✓ Coding agents: Claude Code");
    expect(found.find((line) => line.startsWith("- Not set up here: "))).toContain("Codex");
    expect(found).toContain("✓ OpenAI key in your shell (OPENAI_API_KEY)");
    expect(found).toContain("✓ ElevenLabs key in your shell (ELEVENLABS_API_KEY)");
  });

  it("takes OpenAI for speaking and listening without asking on Quick when its key is there", async () => {
    const { prompter, shown } = scripted(["Quick", "Sam"]);
    await runSetupWizard({ ...deps(prompter), env: { OPENAI_API_KEY: "sk-real-key" } });
    expect(shown).toContain("# Voice (step 3 of 7)");
    expect(shown).not.toContain("? How should Varys speak?");
    expect(shown).toContain(
      "✓ Your OpenAI key works (from the OPENAI_API_KEY environment variable)",
    );
    expect(shown.some((line) => line.includes("To pick other voices"))).toBe(false);
  });

  it("asks how Varys speaks and listens on Quick when there is no key", async () => {
    const { prompter, shown } = scripted(["Quick", "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(deps(prompter));
    expect(shown).toContain("# Voice (step 3 of 7)");
    expect(shown).toContain("? How should Varys speak?");
    expect(shown).toContain("? How should Varys listen?");
    expect(shown.some((line) => line.includes("To pick other voices"))).toBe(false);
    const saved = await config();
    expect(saved.voice).toEqual({
      textToSpeech: { provider: "kokoro" },
      speechToText: { provider: "parakeet" },
    });
  });

  it("asks for the key on Quick when the user picks a service without one", async () => {
    const { prompter, shown } = scripted(["Quick", "OpenAI", "sk-good", "OpenAI", "Sam"]);
    await runSetupWizard(deps(prompter));
    expect(shown).toContain("? OpenAI key (hidden):");
    expect(shown).toContain("✓ Key works. Saved in config.json, which only you can read");
    const saved = await config();
    expect(saved.openai).toEqual({ apiKey: "sk-good" });
  });

  it("goes Quick when the user presses Esc at the first question", async () => {
    const { prompter, shown } = scripted([skipped, "Kokoro (local)", "Parakeet (local)", "Sam"]);
    await runSetupWizard(deps(prompter));
    expect(shown).toContain("# Voice (step 3 of 7)");
  });

  describe("run again", () => {
    /** Sets up once, on Quick with the name given. */
    async function setUpOnce(name: string) {
      await runSetupWizard(
        deps(scripted(["Quick", "Kokoro (local)", "Parakeet (local)", name]).prompter),
      );
    }

    it("offers to keep, review or start over, and keeps everything without a question", async () => {
      await setUpOnce("Sam");
      const { prompter, shown } = scripted(["Keep it"]);
      const { code } = await runSetupWizard(deps(prompter));
      expect(code).toBe(0);
      expect(shown).toContain("Varys is already set up on this computer.");
      expect(shown).toContain("? Keep it/Review/Start over");
      expect(shown).toContain("# Your name (step 4 of 7)");
      expect(shown).toContain("✓ Varys calls you Sam");
      expect(shown.filter((line) => line.startsWith("? "))).toHaveLength(1);
    });

    it("keeps it on Esc", async () => {
      await setUpOnce("Sam");
      const { prompter, shown } = scripted([skipped]);
      await runSetupWizard(deps(prompter));
      expect(shown).toContain("✓ Varys calls you Sam");
    });

    it("asks every question on Review, with what is set now", async () => {
      await setUpOnce("Sam");
      const { prompter, shown } = scripted([
        "Review",
        ["claude-code"],
        "Kokoro (local)",
        "Parakeet (local)",
        "Alex",
      ]);
      await runSetupWizard(deps(prompter));
      expect(shown).toContain("? Your name:");
      expect((await config()).conversation?.userName).toBe("Alex");
    });

    it("sets the old settings aside on Start over, then sets up from scratch", async () => {
      await setUpOnce("Sam");
      const { prompter, shown } = scripted([
        "Start over",
        "Quick",
        "Kokoro (local)",
        "Parakeet (local)",
        skipped,
      ]);
      await runSetupWizard(deps(prompter));
      const aside = join(root, "varys", "config-before-start-over.json");
      expect(shown).toContain(`✓ Your old settings are in ${aside}`);
      expect(shown).toContain("? Quick/Custom");
      const old = JSON.parse(await readFile(aside, "utf8")) as {
        conversation?: { userName?: string };
      };
      expect(old.conversation?.userName).toBe("Sam");
      expect((await config()).conversation?.userName).toBeUndefined();
    });

    it("keeps the settings set aside the first time when starting over again", async () => {
      await setUpOnce("Sam");
      const again = ["Start over", "Quick", "Kokoro (local)", "Parakeet (local)", skipped];
      await runSetupWizard(deps(scripted([...again]).prompter));
      const { prompter, shown } = scripted([...again]);
      await runSetupWizard(deps(prompter));
      const first = join(root, "varys", "config-before-start-over.json");
      const second = join(root, "varys", "config-before-start-over-2.json");
      expect(shown).toContain(`✓ Your old settings are in ${second}`);
      const old = JSON.parse(await readFile(first, "utf8")) as {
        conversation?: { userName?: string };
      };
      expect(old.conversation?.userName).toBe("Sam");
    });
  });

  describe("one part on its own", () => {
    it("changes the voice and downloads what it needs, and nothing else", async () => {
      const { prompter, shown } = scripted(["Kokoro (local)", "Parakeet (local)"]);
      const code = await runSetupPart(deps(prompter), "voice");
      expect(code).toBe(0);
      expect(shown[0]).toBe("┌ how Varys speaks and listens");
      expect(shown.some((line) => line.startsWith("# Found"))).toBe(false);
      expect(installed).toContain("Kokoro voice");
      expect(shown.at(-1)).toBe("└ Saved. A running Varys uses it once it starts again.");
      expect(execs).toEqual([]);
    });

    it("connects the agents ticked, without the rest of setup", async () => {
      const { prompter, shown } = scripted([["claude-code"]]);
      const code = await runSetupPart(deps(prompter), "agents");
      expect(code).toBe(0);
      expect(shown[0]).toBe("┌ which of your coding agents get Varys, and which runs what you ask");
      expect(execs).toContainEqual([
        "claude",
        "plugin",
        "install",
        "varys@varys",
        "--scope",
        "user",
      ]);
      expect(installed).toEqual([]);
    });

    it("asks the name even when there is one", async () => {
      const { prompter } = scripted(["Sam"]);
      await runSetupPart(deps(prompter), "name");
      const again = scripted(["Alex"]);
      await runSetupPart(deps(again.prompter), "name");
      expect(again.shown).toContain("? Your name:");
      expect((await config()).conversation?.userName).toBe("Alex");
    });

    it("asks what Varys is for and writes the picked routines at once", async () => {
      const { prompter, shown } = scripted([["agent-done", "leave"]]);
      expect(await runSetupPart(deps(prompter), "routines")).toBe(0);
      expect(shown).toContain("# What do you want Varys for?");
      expect(shown).toContain("✓ On: When I leave, remember where I left off");
      expect(shown.at(-1)).toBe("└ Done.");
      const routines = join(root, "varys", "Varys General", "routines");
      expect((await readdir(routines)).sort()).toEqual(["agent-done.md", "leave.md"]);
    });

    it("checks the sound on the Varys that runs, with the name setup knows", async () => {
      await runSetupPart(deps(scripted(["Sam"]).prompter), "name");
      const varys = fakeVarys({ running: true, answers: ["Yes."] });
      const { prompter, shown } = fakeTerminal([], (text) => {
        if (text === "Say it out loud") varys.converse("what can you do?", "Plenty.");
      });
      const code = await runSetupPart(
        { ...deps(prompter), sound: { client: varys.client } },
        "sound",
      );
      expect(code).toBe(0);
      expect(varys.asked).toEqual(["Can you hear me, Sam?"]);
      expect(shown).toContain('✓ Varys answered: "Plenty."');
      expect(shown.at(-1)).toBe("└ Done.");
    });

    it("says to start Varys first for the sound check", async () => {
      const varys = fakeVarys();
      const { prompter, shown } = fakeTerminal([]);
      const code = await runSetupPart(
        { ...deps(prompter), sound: { client: varys.client, runningWaitMs: 100 } },
        "sound",
      );
      expect(code).toBe(1);
      expect(shown.at(-1)).toBe(
        "└ Varys isn't running. Start it with `varys start`, then try again.",
      );
    });

    it("says when a download didn't finish, and how to try again", async () => {
      const { prompter, shown } = scripted(["Kokoro (local)", "Parakeet (local)", false]);
      const failing: ModelInstaller = {
        ...model("Kokoro voice"),
        install: async () => {
          throw new Error("offline");
        },
      };
      const code = await runSetupPart(
        deps(prompter, { installers: async () => [failing] }),
        "voice",
      );
      expect(code).toBe(1);
      expect(shown.at(-1)).toBe(
        "└ Saved, but a download didn't finish. `varys setup voice` tries again.",
      );
      await expect(access(join(root, "varys", "config.json"))).resolves.toBeUndefined();
    });
  });

  it("counts the Mac's permissions as a step of their own", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "sk-good", "OpenAI", "Sam"]);
    await runSetupWizard(deps(prompter, { platform: "darwin" }));
    expect(shown).toContain("· ask what Varys and its chats may use on this Mac");
    expect(shown).toContain("# Finishing up (step 5 of 8)");
    expect(shown).toContain("# Permissions (step 6 of 8)");
    expect(shown).toContain("# What do you want Varys for? (step 7 of 8)");
    expect(shown).toContain("# Getting to know you (step 8 of 8)");
  });

  it("asks for a key, and moves to local voices when OpenAI turns it down", async () => {
    const { prompter, shown } = scripted([
      "Custom",
      skipped,
      "OpenAI",
      "sk-wrong",
      "Choose another way to speak",
      "Kokoro (local)",
      "Parakeet (local)",
      skipped,
    ]);
    await runSetupWizard(
      deps(prompter, { check: { ok: false, rejected: true, detail: "HTTP 401" } }),
    );
    expect(shown).toContain("! OpenAI turned that key down (HTTP 401).");
    const saved = await config();
    expect(saved.voice).toEqual({
      textToSpeech: { provider: "kokoro" },
      speechToText: { provider: "parakeet" },
    });
    expect(saved.openai?.apiKey).toBe("");
    // The local voice is downloaded once it is picked.
    expect(installed).toEqual(["wake word", "Kokoro voice"]);
    expect(shown).toContain('- Varys will just say "you".');
  });

  it("never leaves Varys deaf: without a key, it speaks and listens on this computer", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, skipped, skipped, skipped, "Sam"]);
    await runSetupWizard(deps(prompter));
    const saved = await config();
    expect(saved.voice).toEqual({
      textToSpeech: { provider: "kokoro" },
      speechToText: { provider: "parakeet" },
    });
    expect(installed).toEqual(["wake word", "Kokoro voice"]);
    expect(shown).toContain(
      "- No OpenAI key, so Varys uses Kokoro on this computer. Run `varys setup voice` to add one later.",
    );
  });

  it("saves a key that works", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "sk-good", "OpenAI", "Sam"]);
    await runSetupWizard(deps(prompter));
    expect(shown).toContain("✓ Key works. Saved in config.json, which only you can read");
    expect((await config()).openai?.apiKey).toBe("sk-good");
    expect(shown.join("\n")).not.toContain("sk-good");
  });

  it("builds the Mac audio helper while it asks, before Varys first starts", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "sk-good", "OpenAI", "Sam"]);
    const built: string[] = [];
    await runSetupWizard(
      deps(prompter, {
        platform: "darwin",
        buildMacAudio: async (binDir) => {
          built.push(binDir);
          return { ok: true, path: join(binDir, "varys-audio") };
        },
      }),
    );
    expect(built).toEqual([join(root, "varys", "bin")]);
    expect(shown).toContain(
      "✓ Varys hears and speaks through this Mac's own microphone and speakers",
    );
  });

  it("builds the Windows audio helper while it asks, before Varys first starts", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "sk-good", "OpenAI", "Sam"]);
    const built: string[] = [];
    await runSetupWizard(
      deps(prompter, {
        platform: "win32",
        buildWindowsAudio: async (binDir) => {
          built.push(binDir);
          return { ok: true, path: join(binDir, "varys-audio.exe") };
        },
      }),
    );
    expect(built).toEqual([join(root, "varys", "bin")]);
    expect(shown).toContain(
      "✓ Varys hears and speaks through this computer's own microphone and speakers",
    );
  });

  it("says once how sound works when the Mac audio helper can't be built", async () => {
    const { prompter, shown } = scripted(["Custom", skipped, "OpenAI", "sk-good", "OpenAI", "Sam"]);
    await runSetupWizard(
      deps(prompter, {
        platform: "darwin",
        buildMacAudio: async () => ({
          ok: false,
          reason: "the Swift compiler is missing; install it with `xcode-select --install`",
        }),
      }),
    );
    expect(shown).toContain(
      "- Varys uses the console page in Chrome for sound until the Mac audio helper builds (the Swift compiler is missing; install it with `xcode-select --install`).",
    );
  });

  it("says how to get an agent, and goes on without one when asked", async () => {
    const { prompter, shown } = scripted(["Custom", false, skipped, skipped, skipped, skipped]);
    await runSetupWizard(deps(prompter, { claude: false }));
    expect(shown).toContain(
      "! No coding agent is ready for Varys. Claude Code: claude-code is not installed.",
    );
    expect(execs).toEqual([]);
    // Esc keeps OpenAI, but without a key Varys speaks and listens on this computer.
    expect(shown).toContain(
      "✓ Varys speaks and listens on this computer, so nothing you say leaves it",
    );
  });

  it("says why a download failed, tries again when asked, and ends honestly", async () => {
    const { prompter, shown } = scripted([
      "Custom",
      skipped,
      "OpenAI",
      "sk-good",
      "OpenAI",
      "Sam",
      true,
    ]);
    let tries = 0;
    const flaky: ModelInstaller = {
      ...model("wake word (wake-word)"),
      install: async () => {
        tries += 1;
        if (tries === 1) throw new Error("couldn't find github.com: is this computer online?");
        installed.push("wake word (wake-word)");
      },
    };
    const { code } = await runSetupWizard(
      deps(prompter, { installers: async () => [flaky], verify: async () => 0 }),
    );
    expect(shown).toContain(
      "! Couldn't download the wake word: couldn't find github.com: is this computer online?",
    );
    expect(shown).toContain("? Press Enter to try again, or Esc to go on without them.");
    expect(tries).toBe(2);
    expect(installed).toEqual(["wake word (wake-word)"]);
    expect(code).toBe(0);
    expect(shown).toContain("# Varys is ready, Sam");
  });

  it("goes on without a download when the user skips trying again", async () => {
    const { prompter, shown } = scripted([
      "Custom",
      skipped,
      "OpenAI",
      "sk-good",
      "OpenAI",
      "Sam",
      false,
    ]);
    const broken: ModelInstaller = {
      ...model("wake word (wake-word)"),
      install: async () => {
        throw new Error("the connection to github.com broke off (ECONNRESET)");
      },
    };
    const { code } = await runSetupWizard(
      deps(prompter, {
        installers: async () => [broken],
        verify: async (output) => {
          output.err("! The wake word model is missing. `varys setup` downloads it.");
          return 1;
        },
      }),
    );
    expect(shown.filter((line) => line.startsWith("! Couldn't download"))).toHaveLength(1);
    expect(code).toBe(1);
    expect(shown).toContain("# Varys is set up, Sam, but one thing still needs fixing");
    // The check's finding is on the last screen, under its heading.
    const end = shown.slice(
      shown.indexOf("# Varys is set up, Sam, but one thing still needs fixing"),
    );
    expect(end).toContain("! The wake word model is missing. `varys setup` downloads it.");
    expect(end).toContain("`varys doctor` checks again once they're fixed.");
  });

  it("ends with what is on and off, how to change it, and things to try from the picks", async () => {
    const { prompter, shown } = scripted(["Quick", "Sam"]);
    await runSetupWizard({
      ...deps(prompter, {
        platform: "darwin",
        macSwitches: {
          check: async (id) => id !== "screen",
          ask: async () => true,
          microphone: async () => "allowed",
          askMicrophone: async () => true,
          openPage: async () => {},
        },
      }),
      env: { OPENAI_API_KEY: "sk-real-key" },
    });
    const end = shown.slice(shown.indexOf("# Varys is ready, Sam"));
    expect(end).toContain("✓ Claude Code has Varys");
    expect(end).toContain("✓ Hears you and speaks with OpenAI");
    expect(end).toContain("✓ Asks you out loud before a chat does something risky");
    expect(end).toContain("- Off: Screen Recording. `varys setup permissions` turns them on.");
    expect(end).toContain('  "Hey Varys, ask Claude Code to run the tests in my project."');
    expect(end.at(-1)).toBe("└ Run `varys` to start it and see what it's doing.");
  });
  describe("stopped part way with Ctrl+C", () => {
    /** A Varys the wizard starts, and how it is told to stop: asked, or sent a signal. */
    function startable() {
      const signals: string[] = [];
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        kill: (signal: string) => {
          signals.push(signal);
          return true;
        },
      }) as unknown as ChildProcess;
      let started = false;
      // It can be asked to stop once it answers, not while it is still starting.
      let answering = false;
      const on = { name: "This computer", on: true };
      const state: ViewState = {
        place: { id: "home", name: "Home" },
        places: [{ id: "home", name: "Home", devices: { microphone: on, speaker: on } }],
        voice: "ready",
        levels: [],
        devices: {},
        sessions: [],
        tasks: [],
        routines: [],
        conversation: [],
        log: [],
      };
      const tryIt: TryItDependencies = {
        startVarys: () => {
          started = true;
          return child;
        },
        client: {
          sensors: async () => {
            if (!started) throw new Error("Varys isn't running.");
            return [];
          },
          say: async () => ({}),
          ask: async () => "Yes.",
          places: async () => [],
          use: async () => ({ place: "home", ready: true }),
          learn: async () => {
            throw new Error("No microphone is on.");
          },
          stop: async () => {
            if (!answering) throw new Error("Varys isn't running.");
            signals.push("asked to stop");
          },
          watch: async (onState, signal) => {
            if (!started) throw new Error("Varys isn't running.");
            answering = true;
            onState(state);
            if (!signal.aborted) await once(signal, "abort");
          },
        },
        openUrl: async () => {},
        platform: "linux",
        soundWaitMs: 10,
      };
      return { tryIt, signals };
    }

    /** The scripted answers, but Ctrl+C at the wait that shows `text`. */
    function cancelAt(text: string, answers: unknown[]) {
      const scriptedPrompter = scripted(answers).prompter;
      const prompter: Prompter = {
        ...scriptedPrompter,
        wait: async (shown, task) => {
          if (shown === text) throw new WizardCancelled();
          return task(new AbortController().signal);
        },
      };
      return prompter;
    }

    it("counts as not set up when stopped on its first screen, and as set up once done", async () => {
      const paths = varysPaths({ VARYS_HOME: join(root, "varys") });
      const notRunning = { sensors: () => Promise.reject(new Error("not running")) };
      const stopsAtOnce: Prompter = {
        ...scripted([]).prompter,
        select: async () => {
          throw new WizardCancelled();
        },
      };
      await expect(runSetupWizard(deps(stopsAtOnce))).rejects.toBeInstanceOf(WizardCancelled);
      expect(await isFirstRun(paths, notRunning)).toBe(true);

      const { prompter, shown } = scripted([
        "Quick",
        skipped,
        "Kokoro (local)",
        "Parakeet (local)",
        "Sam",
      ]);
      await runSetupWizard(deps(prompter));
      expect(shown).not.toContain("Varys is already set up on this computer.");
      expect(await isFirstRun(paths, notRunning)).toBe(false);
    });

    it("stops its downloads when the user stops setup, so the terminal comes back", async () => {
      let stopped: AbortSignal | undefined;
      const slow: ModelInstaller = {
        ...model("Kokoro voice (kokoro)"),
        install: async (_onProgress, signal) => {
          stopped = signal;
          if (signal !== undefined && !signal.aborted) await once(signal, "abort");
        },
      };
      // Ctrl+C at the voice, while the download runs.
      const prompter: Prompter = {
        ...scripted([skipped]).prompter,
        select: async (_question, choices) => {
          if (choices[0]?.value === "quick") return "custom" as never;
          throw new WizardCancelled();
        },
      };
      await expect(
        runSetupWizard(deps(prompter, { installers: async () => [slow] })),
      ).rejects.toBeInstanceOf(WizardCancelled);
      expect(stopped?.aborted).toBe(true);
    });

    it("stops the Varys it started when the user stops setup while it starts", async () => {
      const { tryIt, signals } = startable();
      const prompter = cancelAt("Starting Varys…", [
        "Custom",
        skipped,
        "Kokoro (local)",
        "Parakeet (local)",
        "Sam",
      ]);
      await expect(runSetupWizard(deps(prompter, { tryIt }))).rejects.toBeInstanceOf(
        WizardCancelled,
      );
      expect(signals).toEqual(["SIGINT"]);
    });

    it("stops the Varys it started when the user stops setup at a later step", async () => {
      const { tryIt, signals } = startable();
      // Varys starts and asks whether the user hears it; the user stops there.
      const prompter = cancelAt("Answer out loud", [
        "Custom",
        skipped,
        "Kokoro (local)",
        "Parakeet (local)",
        "Sam",
      ]);
      await expect(runSetupWizard(deps(prompter, { tryIt }))).rejects.toBeInstanceOf(
        WizardCancelled,
      );
      // Asked rather than signalled, so it shuts down cleanly on Windows too.
      expect(signals).toEqual(["asked to stop"]);
    });
  });
});
