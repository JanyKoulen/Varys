import { describe, expect, it } from "vitest";
import {
  agentLabel,
  agentShortLabel,
  builtInAgents,
  defaultAgentId,
  findAgentKind,
  loginAdvice,
} from "../../src/agents/kinds.js";
import { parseAppConfig } from "../../src/setup/config.js";

const setup = { cwd: "/work", cli: ["node", "/varys/main.js"], settings: {} };

describe("agent kinds", () => {
  it("lists Claude Code first, as the default, and each id once", () => {
    expect(builtInAgents[0]?.id).toBe(defaultAgentId);
    const ids = builtInAgents.map((kind) => kind.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("makes each agent under its own id", () => {
    for (const kind of builtInAgents) {
      expect(kind.create(setup).name).toBe(kind.id);
    }
  });

  it("says it takes messages exactly when it can deliver them", () => {
    for (const kind of builtInAgents) {
      expect(kind.can.deliver).toBe(kind.deliver !== undefined && kind.inboxIn !== undefined);
    }
  });

  it("keeps a session open between turns exactly when the agent it makes can", () => {
    for (const kind of builtInAgents) {
      expect(kind.can.session).toBe(kind.create(setup).openSession !== undefined);
    }
  });

  it("finds a Claude Code session's inbox in its hook's environment", () => {
    const claude = findAgentKind("claude-code");
    expect(claude?.inboxIn?.({ CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/inbox.sock" })).toBe(
      "/tmp/inbox.sock",
    );
    expect(claude?.inboxIn?.({ CLAUDE_CODE_MESSAGING_SOCKET: "" })).toBeUndefined();
  });

  it("finds a Codex session's inbox in the thread id its hooks report", () => {
    const codex = findAgentKind("codex");
    const thread = "019a4f2e-7c1b-7d3e-9a10-2b3c4d5e6f70";
    expect(codex?.can.deliver).toBe(true);
    expect(codex?.inboxIn?.({}, thread)).toBe(thread);
    expect(codex?.inboxIn?.({}, "--help")).toBeUndefined();
    expect(codex?.inboxIn?.({})).toBeUndefined();
  });

  it("reopens a session, or the latest one in the folder", () => {
    expect(findAgentKind("claude-code")?.resumeCommand?.("s 1")).toBe("claude --resume 's 1'");
    expect(findAgentKind("claude-code")?.resumeCommand?.()).toBe("claude --continue");
    expect(findAgentKind("codex")?.resumeCommand?.()).toBe("codex resume --last");
  });

  it("names agents, and falls back to the id for one it doesn't know", () => {
    expect(agentLabel("claude-code")).toBe("Claude Code");
    expect(agentShortLabel("claude-code")).toBe("Claude");
    expect(agentLabel("codex")).toBe("Codex");
    expect(agentLabel("aider")).toBe("aider");
    expect(agentShortLabel("aider")).toBeUndefined();
    expect(agentShortLabel(undefined)).toBeUndefined();
    expect(loginAdvice("codex")).toContain("codex login");
    expect(loginAdvice("aider")).toBe("aider needs you to log in again");
  });
});

describe("agent config", () => {
  it("keeps each agent's own settings under its id", () => {
    const { agent } = parseAppConfig({
      agent: { default: "codex", claudeCode: { model: "opus", maxBudgetUsd: 2 } },
    });
    expect(agent.default).toBe("codex");
    expect(agent.settings).toEqual({
      "claude-code": { model: "opus", maxBudgetUsd: 2 },
      codex: {},
    });
  });

  it("refuses an agent it doesn't know, and leaves out settings an agent doesn't have", () => {
    expect(() => parseAppConfig({ agent: { default: "hermes" } })).toThrow(
      /must be one of "claude-code", "codex", "none"\n.*at agent\.default/,
    );
    const ignored: string[] = [];
    parseAppConfig({ agent: { codex: { maxBudgetUsd: 1 } } }, (setting) => ignored.push(setting));
    expect(ignored).toEqual(["agent.codex.maxBudgetUsd"]);
  });

  it("can start no agent of its own, and keeps that id free", () => {
    expect(parseAppConfig({ agent: { default: "none" } }).agent.default).toBe("none");
    expect(() => parseAppConfig({ agent: { custom: { none: { command: "none" } } } })).toThrow(
      /"none" is taken/,
    );
  });
});
