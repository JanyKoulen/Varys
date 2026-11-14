import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type CommandAgentSpec,
  commandAgentKind,
  commandAgentSchema,
  commandArgs,
  commandReply,
  createCommandAgent,
  spokenAnswer,
} from "../../src/agents/command.js";
import { agentKinds } from "../../src/agents/kinds.js";
import type { CommandResult } from "../../src/agents/process.js";
import type { AgentRequest, ToolGrant } from "../../src/core/providers.js";
import { parseAppConfig } from "../../src/setup/config.js";

const fake = fileURLToPath(new URL("./fixtures/fake-cli-agent.mjs", import.meta.url));

function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    runId: "run-1",
    prompt: "Is the build green?",
    tools: [{ kind: "user" }],
    persist: true,
    timeoutMs: 10_000,
    ...overrides,
  };
}

const spec = (fields: Partial<CommandAgentSpec> = {}): CommandAgentSpec =>
  commandAgentSchema.parse({ command: "aider", ...fields });

function result(fields: Partial<CommandResult> = {}): CommandResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    aborted: false,
    ...fields,
  };
}

describe("command agent arguments", () => {
  it("puts the request where {prompt} is, with how to answer after it", () => {
    const built = commandArgs(spec({ args: ["--yes", "--message", "{prompt}"] }), request());
    if (!built.ok) throw new Error(built.reason);
    expect(built.args.slice(0, 2)).toEqual(["--yes", "--message"]);
    expect(built.args[2]).toMatch(/^Is the build green\?\n\n.*last paragraph/s);
    expect(built.input).toBeUndefined();
  });

  it("writes the request to stdin when no argument takes it", () => {
    const built = commandArgs(spec({ args: ["run"] }), request());
    if (!built.ok) throw new Error(built.reason);
    expect(built.args).toEqual(["run"]);
    expect(built.input).toContain("Is the build green?");
  });

  it("continues a session with the follow-up arguments", () => {
    const resuming = spec({
      args: ["{prompt}"],
      resumeArgs: ["--session", "{session}", "{prompt}"],
      sessionPattern: "session: (\\S+)",
    });
    const built = commandArgs(resuming, request({ resumeSessionId: "s-9" }));
    if (!built.ok) throw new Error(built.reason);
    expect(built.args.slice(0, 2)).toEqual(["--session", "s-9"]);
    const fresh = commandArgs(resuming, request());
    expect(fresh.ok ? fresh.args : []).toHaveLength(1);
  });

  it("puts the request in as written, with its dollar signs and braces", () => {
    const prompt = "Price it at $& or $$5, keep $` and $', and leave {session} alone";
    const resuming = spec({
      resumeArgs: ["--session", "{session}", "--message", "{prompt}"],
      sessionPattern: "session: (\\S+)",
    });
    const built = commandArgs(resuming, request({ prompt, resumeSessionId: "s-9" }));
    if (!built.ok) throw new Error(built.reason);
    expect(built.args.slice(0, 3)).toEqual(["--session", "s-9", "--message"]);
    expect(built.args[3]?.startsWith(`${prompt}\n\n`)).toBe(true);
  });

  it("asks for the answer in the language the user speaks", () => {
    const built = commandArgs(spec({ args: ["{prompt}"] }), request(), "Swedish");
    expect(built.ok && built.args[0]).toMatch(/write that answer in Swedish\.$/);
    const english = commandArgs(spec({ args: ["{prompt}"] }), request());
    expect(english.ok && english.args[0]).not.toContain("speaks");
  });

  it("lists camera frames for the agent to open", () => {
    const built = commandArgs(spec(), request({ images: ["/work/frame.jpg"] }));
    expect(built.ok && built.input).toContain("Camera frames for this run:\n- /work/frame.jpg");
  });

  it("refuses runs it can't limit to their tools", () => {
    const refused: ToolGrant[][] = [[], [{ kind: "read" }], [{ kind: "user" }, { kind: "web" }]];
    for (const tools of refused) {
      const built = commandArgs(spec({ label: "Aider" }), request({ tools }));
      expect(built.ok).toBe(false);
      expect(!built.ok && built.reason).toContain("tools: [user]");
    }
  });
});

describe("command agent answers", () => {
  it("says the last paragraph, without colour codes", () => {
    expect(spokenAnswer("\u001b[2mworking\u001b[0m\n\nAll green.\nNo failures.\n")).toEqual({
      ok: true,
      spoken: "All green. No failures.",
    });
    expect(spokenAnswer("   \n")).toEqual({ ok: false, spoken: "" });
  });

  it("takes Varys's own reply shape when the agent writes it last", () => {
    expect(spokenAnswer('notes\n{"ok":true,"spoken":"Sent it."}')).toEqual({
      ok: true,
      spoken: "Sent it.",
    });
  });

  it("finds the session id, and reads failures", () => {
    const resuming = spec({ sessionPattern: "session (\\w+)" });
    expect(commandReply(result({ stdout: "session abc\n\nDone." }), resuming)).toEqual({
      ok: true,
      spoken: "Done.",
      sessionId: "abc",
    });
    const failed = commandReply(result({ exitCode: 1, stderr: "Error: not logged in" }), spec());
    expect(failed).toMatchObject({ ok: false, error: "auth" });
    const work = "Updated the changelog info.\nfixing the login form failed";
    const crashed = commandReply(result({ exitCode: 1, stdout: work, stderr: "Error" }), spec());
    expect(crashed).toMatchObject({ ok: false, error: "crash" });
    const missing = Object.assign(new Error("spawn aider ENOENT"), { code: "ENOENT" });
    expect(commandReply(result({ spawnError: missing }), spec())).toMatchObject({
      error: "unavailable",
      detail: "aider was not found on PATH",
    });
    expect(commandReply(result({ timedOut: true }), spec()).error).toBe("timeout");
  });
});

describe("command agent", () => {
  const cwd = tmpdir();

  it("runs the command and says its answer", async () => {
    const agent = createCommandAgent(
      "fake",
      spec({ command: process.execPath, args: [fake, "talk", "{prompt}"] }),
      { cwd },
    );
    const reply = await agent.run(request());
    expect(reply).toEqual({ ok: true, spoken: "You asked: Is the build green? It is done." });
  });

  it("reads the request from stdin, and keeps the session to continue", async () => {
    const agent = createCommandAgent(
      "fake",
      spec({
        command: process.execPath,
        args: [fake, "talk"],
        resumeArgs: [fake, "talk", "{session}"],
        sessionPattern: "session: (\\S+)",
      }),
      { cwd },
    );
    const reply = await agent.run(request({ runId: "r7" }));
    expect(reply.sessionId).toBe("s-r7");
    expect(reply.spoken).toBe("You asked: Is the build green? It is done.");
  });

  it("takes a structured answer, and reports a failed run", async () => {
    const json = createCommandAgent(
      "fake",
      spec({ command: process.execPath, args: [fake, "json", "{prompt}"] }),
      { cwd },
    );
    expect(await json.run(request())).toEqual({ ok: true, spoken: "Done: Is the build green?" });
    const failing = createCommandAgent(
      "fake",
      spec({ command: process.execPath, args: [fake, "fail", "{prompt}"] }),
      { cwd },
    );
    expect(await failing.run(request())).toMatchObject({ ok: false, error: "auth" });
  });

  it("is ready when its check exits with 0", async () => {
    const ready = createCommandAgent(
      "fake",
      spec({ command: process.execPath, checkArgs: ["--version"] }),
      { cwd },
    );
    expect(await ready.available()).toEqual({ ok: true });
    const missing = createCommandAgent("gone", spec({ command: "varys-no-such-agent" }), { cwd });
    expect(await missing.available()).toEqual({
      ok: false,
      reason: "varys-no-such-agent is not installed or not on PATH",
    });
  });

  it("fits the contract: resumes only with follow-up arguments, and knows its process", () => {
    const plain = commandAgentKind("aider", spec({ label: "Aider" }));
    expect(plain).toMatchObject({
      id: "aider",
      label: "Aider",
      can: { resume: false, session: false, deliver: false },
    });
    expect(plain.isProcess?.("/home/sam/.local/bin/aider --yes")).toBe(true);
    expect(plain.isProcess?.("/usr/bin/vim notes.md")).toBe(false);
    const resuming = commandAgentKind(
      "aider",
      spec({ resumeArgs: ["{session}"], sessionPattern: "(\\w+)" }),
    );
    expect(resuming.can.resume).toBe(true);
    expect(resuming.label).toBe("aider");
  });
});

describe("command agents in config", () => {
  it("adds an agent from config.json, which can be the default", () => {
    const { agent } = parseAppConfig({
      agent: {
        default: "aider",
        custom: { aider: { label: "Aider", command: "aider", args: ["--message", "{prompt}"] } },
      },
    });
    expect(agent.default).toBe("aider");
    expect(agent.custom.aider).toMatchObject({ command: "aider", checkArgs: ["--version"] });
    expect(agentKinds(agent.custom).map((kind) => kind.id)).toEqual([
      "claude-code",
      "codex",
      "aider",
    ]);
  });

  it("refuses a built-in id, and follow-ups without a way to find the session", () => {
    expect(() => parseAppConfig({ agent: { custom: { codex: { command: "codex" } } } })).toThrow(
      /is built in/,
    );
    expect(() =>
      parseAppConfig({ agent: { custom: { a: { command: "a", resumeArgs: ["--continue"] } } } }),
    ).toThrow(/\{session\}[\s\S]*sessionPattern/);
    expect(() =>
      parseAppConfig({ agent: { custom: { a: { command: "a", sessionPattern: "(" } } } }),
    ).toThrow(/not a regular expression/);
  });
});
