import { describe, expect, it } from "vitest";
import { codexKind } from "../../src/agents/codex.js";
import { runsProgram } from "../../src/agents/process.js";
import { findHarness, parseProcessTable, processAlive } from "../../src/chats/harness.js";

const table = parseProcessTable(`
    1     0 /sbin/launchd
  500     1 /bin/zsh -l
  600   500 claude
  610   600 /bin/sh -c varys notify --source claude-code
  611   610 node /usr/local/bin/varys notify --source claude-code
  700   500 node /opt/homebrew/bin/codex
  710   700 node /usr/local/bin/varys mcp
  800   500 /bin/zsh
  900   500 node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js
  910   900 node /usr/local/bin/varys mcp
  920   500 /opt/homebrew/lib/codex-aarch64-apple-darwin
  930   920 varys mcp
`);

describe("harness", () => {
  it("walks up to the Claude Code or Codex process, and says which it is", () => {
    expect(findHarness(table, 611)).toEqual({ pid: 600, agent: "claude-code" });
    expect(findHarness(table, 710)).toEqual({ pid: 700, agent: "codex" });
    expect(findHarness(table, 800)).toBeUndefined();
    expect(findHarness(table, 910)).toEqual({ pid: 900, agent: "claude-code" });
    expect(findHarness(table, 930)).toEqual({ pid: 920, agent: "codex" });
    expect(findHarness(table, 12345)).toBeUndefined();
  });

  it("finds any agent that knows its own process", () => {
    const other = parseProcessTable(`
  500     1 /bin/zsh
  600   500 /home/sam/.local/bin/aider --yes
  610   600 varys mcp
`);
    expect(findHarness(other, 610)).toBeUndefined();
    const aider = {
      ...codexKind,
      id: "aider",
      isProcess: (command: string) => runsProgram(command, "aider"),
    };
    expect(findHarness(other, 610, [aider])).toEqual({ pid: 600, agent: "aider" });
  });
});

describe("processAlive", () => {
  it("tells a running process from one that is gone", () => {
    expect(processAlive(process.pid)).toBe(true);
    // Above any process id the system hands out.
    expect(processAlive(2 ** 30)).toBe(false);
  });
});
