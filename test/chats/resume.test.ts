import { describe, expect, it } from "vitest";
import { resumeCommand } from "../../src/chats/resume.js";

describe("resume command", () => {
  it("reopens Claude Code and Codex sessions in their folder", () => {
    expect(resumeCommand("claude-code", "abc-123", "/Users/alex/.varys/agent")).toBe(
      "cd /Users/alex/.varys/agent && claude --resume abc-123",
    );
    expect(resumeCommand("codex", "thread-1")).toBe("codex resume thread-1");
  });

  it("quotes folders a shell would split", () => {
    expect(resumeCommand("claude-code", "s1", "/Users/alex/My Project's")).toBe(
      `cd '/Users/alex/My Project'\\''s' && claude --resume s1`,
    );
  });

  it("opens a copy when asked, where the agent can", () => {
    expect(resumeCommand("claude-code", "s1", undefined, { fork: true })).toBe(
      "claude --resume s1 --fork-session",
    );
    expect(resumeCommand("codex", "thread-1", undefined, { fork: true })).toBe(
      "codex resume thread-1",
    );
  });

  it("knows only the agents it can resume", () => {
    expect(resumeCommand("aider", "s1")).toBeUndefined();
  });
});
