import { describe, expect, it } from "vitest";
import { spokenFailure } from "../../src/agents/spoken-failure.js";

describe("spokenFailure", () => {
  it("names the agent in plain words", () => {
    expect(spokenFailure("unavailable", "claude-code")).toBe(
      "Sorry, I couldn't reach Claude Code; varys doctor in a terminal shows why.",
    );
    // What to do, said without the command's quote marks.
    expect(spokenFailure("auth", "codex")).toBe(
      "Sorry, Codex needs you to log in again: run codex login.",
    );
    expect(spokenFailure(undefined, "codex")).toBe(
      "Sorry, something went wrong with Codex; ask me what just happened to hear more.",
    );
    // Asking what happened would fail the same way: the user hears what is wrong.
    expect(spokenFailure("offline", "claude-code")).toBe(
      "Sorry, Claude Code can't reach the internet right now; try again once this computer is back online.",
    );
    // Asking again would be turned down the same way: the user hears what to change.
    expect(spokenFailure("model", "codex", "gpt-6-luna")).toBe(
      "Sorry, Codex doesn't accept the model gpt-6-luna; pick another model in its settings.",
    );
    expect(spokenFailure("model", "codex")).toBe(
      "Sorry, Codex doesn't accept the model it's set to use; pick another model in its settings.",
    );
    // Said only when the user asked for the stop, and Varys says it then itself.
    expect(spokenFailure("cancelled", "claude-code")).toBe("");
  });
});
