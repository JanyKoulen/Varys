import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Choice, type Prompter, skipped } from "../../../../src/cli/wizard/prompts.js";
import {
  type AgentsStepDependencies,
  agentsStep,
} from "../../../../src/cli/wizard/steps/agents.js";
import { varysPaths } from "../../../../src/core/paths.js";

/**
 * Picks `pick` from the tick list and `own` for Varys's own agent, and keeps what the step
 * showed and offered.
 */
function picking(pick: unknown, own: unknown = skipped) {
  const shown: string[] = [];
  const offered: { choices: Choice<unknown>[]; ticked: unknown[] }[] = [];
  const asked: { question: string; choices: Choice<unknown>[]; initial?: number }[] = [];
  const prompter = {
    paint: (text: string) => text,
    heading: (text: string, step?: string) => shown.push(`# ${text} (${step})`),
    say: (text: string) => shown.push(text),
    done: (text: string) => shown.push(`✓ ${text}`),
    problem: (text: string, fix?: string) => {
      shown.push(`! ${text}`);
      if (fix !== undefined) shown.push(`  ${fix}`);
    },
    note: (text: string) => shown.push(`- ${text}`),
    enter: async () => false,
    multiSelect: async (_question: string, choices: Choice<unknown>[], ticked: unknown[] = []) => {
      offered.push({ choices, ticked });
      return pick;
    },
    select: async (question: string, choices: Choice<unknown>[], initial?: number) => {
      asked.push({ question, choices, initial });
      return own;
    },
  } as unknown as Prompter;
  return { prompter, shown, offered, asked };
}

describe("the agents step", () => {
  let root: string;
  let execs: string[][];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "varys-agents-step-"));
    for (const folder of [".claude", ".codex", ".gemini"]) {
      await mkdir(join(root, "user", folder), { recursive: true });
    }
    await mkdir(join(root, "varys"), { recursive: true });
    execs = [];
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const paths = () => varysPaths({ VARYS_HOME: join(root, "varys") });
  const config = async () => JSON.parse(await readFile(paths().config, "utf8"));

  function deps(signedIn = ["claude-code", "codex"]): AgentsStepDependencies {
    return {
      paths: paths(),
      env: {},
      userHome: join(root, "user"),
      cli: ["node", "/opt/varys/cli/main.js"],
      status: async (name) =>
        signedIn.includes(name)
          ? { ok: true }
          : { ok: false, reason: `${name === "codex" ? "Codex" : "Claude Code"} is not installed` },
      exec: async (command, args) => {
        execs.push([command, ...args]);
        return 0;
      },
      settleCodex: async () => {
        execs.push(["codex test turn"]);
        return { kind: "answered" };
      },
      skillSource: join(root, "no-skill"),
      packageRoot: "/opt/varys",
      platform: "linux",
    };
  }

  it("lists every agent, ticks the ready ones and greys out the rest with why", async () => {
    const { prompter, offered } = picking(skipped);
    await agentsStep(prompter, deps(["claude-code"]), { step: "step 2 of 5" });
    expect(offered[0]?.choices).toEqual([
      { value: "claude-code", label: "Claude Code", detail: "tools · hooks · skill" },
      { value: "codex", label: "Codex", detail: "not installed", disabled: true },
      { value: "opencode", label: "OpenCode", detail: "not installed", disabled: true },
      { value: "gemini-cli", label: "Gemini CLI", detail: "tools · hooks · skill" },
      { value: "cursor", label: "Cursor", detail: "not installed", disabled: true },
    ]);
    expect(offered[0]?.ticked).toEqual(["claude-code", "gemini-cli"]);
  });

  it("connects the ticked agents, takes Varys out of the others and remembers them", async () => {
    const { prompter, shown } = picking(["claude-code"]);
    await agentsStep(prompter, deps(), { step: "step 2 of 5" });
    expect(shown).toContain(
      "✓ Claude Code is connected: its chats can talk to you out loud through Varys (the Varys plugin)",
    );
    expect(shown).toContain("- Codex and Gemini CLI don't get Varys.");
    expect(execs).toContainEqual(["claude", "plugin", "install", "varys@varys", "--scope", "user"]);
    expect(execs).toContainEqual(["codex", "mcp", "remove", "varys"]);
    expect(execs).not.toContainEqual(expect.arrayContaining(["codex", "mcp", "add"]));
    expect((await config()).agent).toEqual({ leftOut: ["codex", "gemini-cli"] });
  });

  it("leaves an agent left out before unticked, and keeps it out while it is gone", async () => {
    await writeFile(paths().config, JSON.stringify({ agent: { leftOut: ["codex", "cursor"] } }));
    const { prompter, offered } = picking(skipped);
    await agentsStep(prompter, deps(), { step: "step 2 of 5" });
    expect(offered[0]?.ticked).toEqual(["claude-code", "gemini-cli"]);
    // Cursor isn't installed now; it stays left out for when it is.
    expect((await config()).agent).toEqual({ leftOut: ["cursor", "codex"] });
  });

  it("forgets an agent the user ticks again", async () => {
    await writeFile(paths().config, JSON.stringify({ agent: { leftOut: ["codex"] } }));
    const { prompter } = picking(["claude-code", "codex", "gemini-cli"]);
    await agentsStep(prompter, deps(), { step: "step 2 of 5" });
    expect((await config()).agent).toEqual({});
    expect(execs).toContainEqual(expect.arrayContaining(["codex", "mcp", "add", "varys"]));
  });

  it("connects every ready agent unasked on Quick, but those left out before", async () => {
    await writeFile(paths().config, JSON.stringify({ agent: { leftOut: ["codex"] } }));
    const { prompter, shown, offered } = picking(skipped);
    await agentsStep(prompter, deps(), { step: "step 2 of 5", quick: true });
    expect(offered).toEqual([]);
    expect(shown[0]).toBe("# Your agents (step 2 of 5)");
    expect(shown).toContain(
      "✓ Gemini CLI is connected: its chats can talk to you out loud through Varys",
    );
    expect(execs).not.toContainEqual(expect.arrayContaining(["codex", "mcp", "add"]));
    expect((await config()).agent).toEqual({ leftOut: ["codex"] });
  });

  it("asks which ready agent runs what the user asks out loud, Claude Code first", async () => {
    const { prompter, shown, asked } = picking(["claude-code", "codex"], "codex");
    await agentsStep(prompter, deps(), { step: "step 2 of 5" });
    expect(asked).toEqual([
      {
        question: "Which one runs what you ask Varys out loud?",
        choices: [
          { value: "claude-code", label: "Claude Code" },
          { value: "codex", label: "Codex" },
        ],
        initial: 0,
      },
    ]);
    expect(shown).toContain("✓ Varys runs what you ask it out loud on Codex");
    expect((await config()).agent.default).toBe("codex");
  });

  it("keeps the agent Varys runs on when the user presses Enter or Esc", async () => {
    await writeFile(paths().config, JSON.stringify({ agent: { default: "codex" } }));
    for (const own of ["codex", skipped]) {
      const { prompter, asked } = picking(["claude-code", "codex"], own);
      await agentsStep(prompter, deps(), { step: "step 2 of 5" });
      expect(asked[0]?.initial).toBe(1);
      expect((await config()).agent.default).toBe("codex");
    }
  });

  it("doesn't ask which agent runs it when only one Varys can start is ready", async () => {
    const { prompter, asked } = picking(["claude-code", "gemini-cli"]);
    await agentsStep(prompter, deps(["claude-code"]), { step: "step 2 of 5" });
    expect(asked).toEqual([]);
    expect((await config()).agent?.default).toBeUndefined();
  });

  it("tries one Codex turn and says what it found", async () => {
    const switched = { kind: "switched", to: "offered" } as const;
    const first = picking(["claude-code", "codex"]);
    const turn = await agentsStep(
      first.prompter,
      { ...deps(), settleCodex: async () => switched },
      { step: "step 2 of 5" },
    );
    expect(turn).toEqual(switched);
    expect(first.shown).toContain(
      "✓ Your Codex account refused Codex's default model, so Varys now runs Codex on offered, one it offers.",
    );

    const second = picking(["claude-code", "codex"]);
    await agentsStep(
      second.prompter,
      { ...deps(), settleCodex: async () => ({ kind: "refused", model: "gone" }) },
      { step: "step 2 of 5" },
    );
    expect(second.shown).toContain(
      "! Codex is signed in, but your account refused the model gone, so Varys's Codex runs fail.",
    );

    // Codex left out: no turn.
    execs = [];
    await agentsStep(picking(["claude-code"]).prompter, deps(), { step: "step 2 of 5" });
    expect(execs).not.toContainEqual(["codex test turn"]);
  });

  it("on Quick too, asks which ready agent runs it, the current one first", async () => {
    await writeFile(paths().config, "{}");
    const { prompter, shown, asked } = picking(skipped, "codex");
    await agentsStep(prompter, deps(), { step: "step 2 of 5", quick: true });
    expect(asked).toEqual([
      {
        question: "Which one runs what you ask Varys out loud?",
        choices: [
          { value: "claude-code", label: "Claude Code" },
          { value: "codex", label: "Codex" },
        ],
        initial: 0,
      },
    ]);
    expect(shown.join("\n")).not.toContain("picks another");
    expect(shown).toContain("✓ Varys runs what you ask it out loud on Codex");
    expect((await config()).agent.default).toBe("codex");
  });

  it("on Quick, keeps the current agent when the user presses Enter", async () => {
    await writeFile(paths().config, JSON.stringify({ agent: { default: "codex" } }));
    const { prompter, shown, asked } = picking(skipped, "codex");
    await agentsStep(prompter, deps(), { step: "step 2 of 5", quick: true });
    expect(asked[0]?.initial).toBe(1);
    expect(shown.some((line) => line.includes("Varys runs what you ask"))).toBe(false);
    expect((await config()).agent.default).toBe("codex");
  });

  it("on Quick, asks nothing when only one agent Varys can start is ready", async () => {
    await writeFile(paths().config, "{}");
    const { prompter, asked } = picking(skipped);
    await agentsStep(prompter, deps(["claude-code"]), { step: "step 2 of 5", quick: true });
    expect(asked).toEqual([]);
    expect((await config()).agent?.default).toBeUndefined();
  });

  it("goes on without an agent when none is ready", async () => {
    await rm(join(root, "user", ".gemini"), { recursive: true });
    const { prompter, shown, offered } = picking(skipped);
    await agentsStep(prompter, deps([]), { step: "step 2 of 5" });
    expect(offered).toEqual([]);
    expect(shown).toContain("! No coding agent is ready for Varys. Claude Code: not installed.");
    expect(shown).toContain(
      "  Install Claude Code from https://code.claude.com, then run `claude` once and sign in.",
    );
    expect(shown).toContain(
      "- Varys still hears, sees and speaks. Run `varys setup` again to add an agent.",
    );
  });

  it("asks only for a sign-in when Claude Code is there but signed out", async () => {
    await rm(join(root, "user", ".gemini"), { recursive: true });
    const { prompter, shown } = picking(skipped);
    const signedOut: AgentsStepDependencies = {
      ...deps([]),
      status: async () => ({
        ok: false,
        installed: true,
        reason: "Claude Code is not logged in; run `claude` and log in",
      }),
    };
    await agentsStep(prompter, signedOut, { step: "step 2 of 5" });
    expect(shown).toContain(
      "! No coding agent is ready for Varys. Claude Code: not logged in; run `claude` and log in.",
    );
    expect(shown).toContain("  Sign in to Claude Code in another terminal, then come back here.");
    expect(shown.join("\n")).not.toContain("Install Claude Code");
  });
});
