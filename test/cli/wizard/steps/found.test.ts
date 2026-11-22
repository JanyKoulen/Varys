import { describe, expect, it } from "vitest";
import type { Prompter } from "../../../../src/cli/wizard/prompts.js";
import { showFound } from "../../../../src/cli/wizard/steps/found.js";
import type { FoundAgent } from "../../../../src/setup/agents.js";

function recording() {
  const shown: string[] = [];
  const prompter = {
    done: (text: string) => shown.push(`✓ ${text}`),
    note: (text: string) => shown.push(`- ${text}`),
  } as unknown as Prompter;
  return { prompter, shown };
}

const agent = (id: FoundAgent["id"], label: string, rest: Partial<FoundAgent>): FoundAgent => ({
  id,
  label,
  ready: false,
  installed: false,
  gets: ["tools", "hooks", "skill"],
  ...rest,
});

describe("what setup found", () => {
  it("tells an agent that only needs signing in from one that isn't here", () => {
    const { prompter, shown } = recording();
    showFound(
      prompter,
      [
        agent("claude-code", "Claude Code", {
          installed: true,
          reason: "Claude Code is not logged in; run `claude` and log in",
        }),
        agent("codex", "Codex", { reason: "Codex is not installed or not on PATH" }),
        agent("opencode", "OpenCode", { ready: true, installed: true }),
      ],
      [],
    );
    expect(shown).toEqual([
      "✓ Coding agents: OpenCode",
      "- Claude Code is not logged in; run `claude` and log in",
      "- Not set up here: Codex",
    ]);
  });
});
