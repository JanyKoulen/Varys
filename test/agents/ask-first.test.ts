import { describe, expect, it } from "vitest";
import { askFirstMatcher, askFirstRule } from "../../src/agents/ask-first.js";
import { askFirstRules } from "../../src/agents/claude-args.js";

describe("ask-first rules for Codex", () => {
  const shell = (command: string) => askFirstRule("Bash", { command });

  it("asks before the commands Claude Code's rules name, in a line of several too", () => {
    expect(shell("rm -rf build")).toBe("Bash(rm *)");
    expect(shell("rm")).toBe("Bash(rm *)");
    expect(shell("rmdir old")).toBe("Bash(rmdir *)");
    expect(shell("git push origin main")).toBe("Bash(git push *)");
    expect(shell("cd app && git push")).toBe("Bash(git push *)");
    expect(shell("ls; rm notes.txt")).toBe("Bash(rm *)");
    // Codex calls its shell Bash on Windows too.
    expect(shell("remove-item .\\old -Recurse")).toBe("PowerShell(Remove-Item *)");
  });

  it("lets other commands go on without asking", () => {
    expect(shell("ls -la")).toBeUndefined();
    expect(shell("rmate notes.txt")).toBeUndefined();
    expect(shell("git status")).toBeUndefined();
    expect(shell("echo 'rm -rf /' > notes.txt")).toBeUndefined();
    expect(askFirstRule("Bash", {})).toBeUndefined();
  });

  it("asks before the MCP tools the rules name", () => {
    expect(askFirstRule("mcp__mail__send_draft", {})).toBe("mcp__*__send*");
    expect(askFirstRule("mcp__shop__checkout", {})).toBe("mcp__*__checkout*");
    expect(askFirstRule("mcp__files__delete_file", {})).toBe("mcp__*__delete*");
    expect(askFirstRule("mcp__mail__search_threads", {})).toBeUndefined();
    expect(askFirstRule("apply_patch", { command: "rm x" })).toBeUndefined();
  });

  it("matches the shell and those MCP tools, and nothing else, in Codex's hook matcher", () => {
    const matcher = new RegExp(askFirstMatcher());
    for (const tool of ["Bash", "mcp__mail__send_draft", "mcp__git__push_branch"]) {
      expect(matcher.test(tool)).toBe(true);
    }
    for (const tool of ["apply_patch", "mcp__mail__search_threads", "web_search", "Bashful"]) {
      expect(matcher.test(tool)).toBe(false);
    }
    // One alternative for each MCP rule, and one for the shell.
    const mcp = askFirstRules.filter((rule) => rule.startsWith("mcp__")).length;
    expect(askFirstMatcher().split("|")).toHaveLength(mcp + 1);
  });
});
