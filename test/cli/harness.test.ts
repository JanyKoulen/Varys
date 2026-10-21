import { describe, expect, it } from "vitest";
import { findHarness, loadsVarysChannel, parseProcessTable } from "../../src/cli/harness.js";

const table = parseProcessTable(`
    1     0 /sbin/launchd
  500     1 /bin/zsh -l
  600   500 claude --dangerously-load-development-channels server:varys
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
  it("walks up to the Claude Code or Codex process", () => {
    expect(findHarness(table, 611)).toEqual({ pid: 600, channel: true });
    expect(findHarness(table, 710)).toEqual({ pid: 700, channel: false });
    expect(findHarness(table, 800)).toBeUndefined();
    expect(findHarness(table, 910)).toEqual({ pid: 900, channel: false });
    expect(findHarness(table, 930)).toEqual({ pid: 920, channel: false });
    expect(findHarness(table, 12345)).toBeUndefined();
  });

  it("knows a session started with the varys channel", () => {
    expect(loadsVarysChannel("claude --channels server:varys,server:other")).toBe(true);
    expect(loadsVarysChannel("claude --dangerously-load-development-channels=server:varys")).toBe(
      true,
    );
    expect(loadsVarysChannel("claude")).toBe(false);
    expect(loadsVarysChannel("claude --channels server:other")).toBe(false);
  });
});
