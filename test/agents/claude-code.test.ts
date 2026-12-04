import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  askFirstChecks,
  askFirstRules,
  claudeCodeArgs,
  otherSessionTools,
} from "../../src/agents/claude-args.js";
import { createClaudeCodeAgent } from "../../src/agents/claude-code.js";
import {
  claudeToolCalls,
  claudeToolName,
  createClaudeAnswerReader,
} from "../../src/agents/claude-output.js";
import type { AgentRequest, ToolGrant } from "../../src/core/providers.js";

const fakeClaude = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const cwd = join(tmpdir(), "varys-agent-home");

function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    runId: "run-1",
    prompt: "Summarise my open pull requests.",
    tools: [],
    persist: false,
    timeoutMs: 10_000,
    ...overrides,
  };
}

function argsFor(tools: ToolGrant[], overrides: Partial<AgentRequest> = {}): string[] {
  const built = claudeCodeArgs(request({ tools, ...overrides }), { cwd });
  if (!built.ok) {
    throw new Error(built.reason);
  }
  return built.args;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function allowedTools(args: string[]): string[] {
  const index = args.indexOf("--allowedTools");
  return index === -1 ? [] : args.slice(index + 1);
}

describe("claudeCodeArgs", () => {
  it("runs headless with JSON output, a reply schema and no permission prompts", () => {
    const args = argsFor([]);
    expect(args[0]).toBe("-p");
    expect(valueAfter(args, "--output-format")).toBe("json");
    expect(JSON.parse(valueAfter(args, "--json-schema") ?? "")).toMatchObject({
      required: ["ok", "spoken"],
    });
    expect(valueAfter(args, "--permission-mode")).toBe("dontAsk");
    expect(valueAfter(args, "--permission-prompts")).toBe("none");
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain("--chrome");
  });

  it("gives a run with the user's own settings Claude in Chrome, for auto mode to judge", () => {
    const args = argsFor([{ kind: "user" }]);
    expect(args).toContain("--chrome");
    expect(args).not.toContain("mcp__claude-in-chrome");
  });

  it("gives Varys's own MCP server with its tools always loaded, in place of the user's", () => {
    const built = claudeCodeArgs(request({ tools: [{ kind: "user" }] }), {
      cwd,
      varysMcp: ["node", "/opt/varys/main.js", "mcp"],
    });
    if (!built.ok) throw new Error(built.reason);
    expect(JSON.parse(valueAfter(built.args, "--mcp-config") ?? "{}")).toEqual({
      mcpServers: {
        varys: {
          type: "stdio",
          command: "node",
          args: ["/opt/varys/main.js", "mcp"],
          alwaysLoad: true,
        },
      },
    });
    expect(argsFor([{ kind: "user" }])).not.toContain("--mcp-config");
  });

  it("gives a run without grants no tools at all", () => {
    const args = argsFor([]);
    expect(valueAfter(args, "--tools")).toBe("");
    expect(args).not.toContain("--allowedTools");
  });

  it("never puts the prompt in the arguments", () => {
    expect(argsFor([{ kind: "read" }])).not.toContain("Summarise my open pull requests.");
  });

  it("translates grants into built-in tools and allow rules", () => {
    const args = argsFor([
      { kind: "read" },
      { kind: "edit", paths: ["memory/**"] },
      { kind: "shell", prefix: ["gh", "pr", "list"] },
      { kind: "mcp", server: "varys", tools: ["say", "look"] },
      { kind: "mcp", server: "github" },
      { kind: "web" },
    ]);
    expect(valueAfter(args, "--tools")).toBe("Bash,Edit,Glob,Grep,Read,WebFetch,WebSearch,Write");
    expect(allowedTools(args)).toEqual([
      "Read(./**)",
      "Read(memory/**)",
      "Edit(memory/**)",
      "Bash(gh pr list)",
      "Bash(gh pr list *)",
      // To wait before trying the command again.
      "Bash(sleep *)",
      "mcp__varys__say",
      "mcp__varys__look",
      "mcp__github",
      "WebFetch",
      "WebSearch",
    ]);
  });

  it("leaves tools to the user's own settings for a user grant and asks for the rest", () => {
    const args = argsFor([{ kind: "user" }, { kind: "mcp", server: "varys", tools: ["ask"] }]);
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--permission-prompts");
    expect(valueAfter(args, "--permission-mode")).toBe("auto");
    expect(args).not.toContain("--permission-prompt-tool");
    expect(JSON.parse(valueAfter(args, "--settings") ?? "")).toEqual({
      enabledPlugins: { "varys@varys": false },
      // Work goes to the user's other chats only through Varys, never Claude Code's own list.
      permissions: { ask: askFirstRules, deny: ["ListAgents", "SendMessage"] },
      autoMode: { hard_deny: ["$defaults", ...askFirstChecks] },
    });
    // Varys's own tools never need asking.
    expect(allowedTools(args)).toEqual([
      "mcp__varys__say",
      "mcp__varys__ask",
      "mcp__varys__look",
      "mcp__varys__now",
      "mcp__varys__use",
      "mcp__varys__watch",
      "mcp__varys__when",
      "mcp__varys__learn",
      "mcp__varys__handoff",
      "mcp__varys__tell",
      "mcp__varys__open_chat",
      "ToolSearch",
      "Skill",
      "Read(memory/profile.md)",
      "Edit(memory/profile.md)",
      "Write(memory/profile.md)",
    ]);
  });

  it("asks out loud through the permission hooks when it has them", () => {
    const built = claudeCodeArgs(request({ tools: [{ kind: "user" }] }), {
      cwd,
      approveCommand: { command: "/usr/bin/node /srv/varys/main.js approve" },
      allowedCommand: { command: "/usr/bin/node /srv/varys/main.js allowed" },
    });
    if (!built.ok) throw new Error(built.reason);
    const approve = [
      {
        hooks: [
          { type: "command", command: "/usr/bin/node /srv/varys/main.js approve", timeout: 600 },
        ],
      },
    ];
    expect(JSON.parse(valueAfter(built.args, "--settings") ?? "")).toEqual({
      enabledPlugins: { "varys@varys": false },
      permissions: { ask: askFirstRules, deny: otherSessionTools },
      autoMode: { hard_deny: ["$defaults", ...askFirstChecks] },
      hooks: {
        // A prompt, and a step auto mode stopped, are both asked out loud.
        PermissionRequest: approve,
        PermissionDenied: approve,
        // The retry of a stopped step the user said yes to goes through.
        PreToolUse: [
          {
            hooks: [
              {
                type: "command",
                command: "/usr/bin/node /srv/varys/main.js allowed",
                timeout: 10,
              },
            ],
          },
        ],
      },
    });
  });

  it("always asks before sending, deleting, pushing or paying", () => {
    for (const rule of [
      "mcp__*__send*",
      "Bash(rm *)",
      "Bash(git push *)",
      "PowerShell(Remove-Item *)",
      "PowerShell(git push *)",
      "mcp__*__pay*",
    ]) {
      expect(askFirstRules).toContain(rule);
    }
    // However it is done, also with a script or in a browser, and also when the user asked.
    expect(askFirstChecks.map((check) => check.split(":")[0])).toEqual([
      "Messaging People",
      "Payments",
    ]);
    for (const check of askFirstChecks) {
      expect(check).toContain("even when the user asked for it");
    }
  });

  it("keeps the permission mode of runs without a user grant", () => {
    const args = argsFor([{ kind: "read" }]);
    expect(valueAfter(args, "--permission-mode")).toBe("dontAsk");
    // Only the Varys plugin is left off: Varys passes its own tools and hooks.
    expect(JSON.parse(valueAfter(args, "--settings") ?? "")).toEqual({
      enabledPlugins: { "varys@varys": false },
    });
  });

  it("enables Claude in Chrome for a browser grant", () => {
    const args = argsFor([{ kind: "browser" }]);
    expect(args).toContain("--chrome");
    expect(allowedTools(args)).toEqual([
      "mcp__claude-in-chrome",
      "mcp__claude-in-chrome__javascript_tool",
    ]);
  });

  it("limits the browser to named tools when given", () => {
    const args = argsFor([{ kind: "browser", tools: ["navigate", "get_page_text"] }]);
    expect(allowedTools(args)).toEqual([
      "mcp__claude-in-chrome__navigate",
      "mcp__claude-in-chrome__get_page_text",
    ]);
  });

  it("passes resume, persistence, turn, budget and model options", () => {
    const built = claudeCodeArgs(
      request({ resumeSessionId: "session-9", persist: true, maxTurns: 8 }),
      { cwd, maxBudgetUsd: 0.5, model: "sonnet" },
    );
    expect(built.ok).toBe(true);
    const args = built.ok ? built.args : [];
    expect(valueAfter(args, "--resume")).toBe("session-9");
    expect(args).not.toContain("--no-session-persistence");
    expect(valueAfter(args, "--max-turns")).toBe("8");
    expect(valueAfter(args, "--max-budget-usd")).toBe("0.5");
    expect(valueAfter(args, "--model")).toBe("sonnet");
    expect(args).not.toContain("--fork-session");
    const forked = claudeCodeArgs(
      request({ resumeSessionId: "session-9", forkSession: true, persist: true }),
      { cwd },
    );
    expect(forked.ok && forked.args.slice(forked.args.indexOf("--resume"))).toEqual(
      expect.arrayContaining(["--resume", "session-9", "--fork-session"]),
    );
  });

  it("prefers the routine model and streams only when a run is being timed", () => {
    const preferred = claudeCodeArgs(request({ model: "haiku" }), { cwd, model: "sonnet" });
    expect(preferred.ok && valueAfter(preferred.args, "--model")).toBe("haiku");
    expect(preferred.ok && preferred.args).not.toContain("--verbose");

    const timed = argsFor([], { onProgress: () => {} });
    expect(valueAfter(timed, "--output-format")).toBe("stream-json");
    expect(timed).toContain("--verbose");
  });

  it("reads a tool name from a stream event", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "mcp__varys__say" }] },
    });
    expect(claudeToolName(line)).toBe("mcp__varys__say");
    expect(
      claudeToolName('{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}'),
    ).toBeUndefined();
  });

  it("reads every tool call in a stream event, with what each one does", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", name: "Bash", input: { command: "gh pr list", description: "PRs" } },
          { type: "tool_use", name: "Read", input: { file_path: "/tmp/notes.md" } },
          { type: "tool_use", name: "mcp__varys__look", input: {} },
        ],
      },
    });
    expect(claudeToolCalls(line)).toEqual([
      { name: "Bash", input: "gh pr list" },
      { name: "Read", input: "/tmp/notes.md" },
      { name: "mcp__varys__look" },
    ]);
    expect(claudeToolCalls("not json")).toEqual([]);
    // A partial message only repeats a call its whole message reports.
    const partial = JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_start", content_block: { type: "tool_use", name: "Bash" } },
    });
    expect(claudeToolCalls(partial)).toEqual([]);
  });

  it("streams partial messages when the answer is wanted as it is written", () => {
    const args = argsFor([], { onText: () => {} });
    expect(valueAfter(args, "--output-format")).toBe("stream-json");
    expect(args).toContain("--verbose");
    expect(args).toContain("--include-partial-messages");
    expect(argsFor([], { onProgress: () => {} })).not.toContain("--include-partial-messages");
  });

  it("reads the structured reply's spoken text from partial messages", () => {
    const pieces: string[] = [];
    const read = createClaudeAnswerReader((text) => pieces.push(text));
    const event = (index: number, inner: object, parent: string | null = null) =>
      JSON.stringify({
        type: "stream_event",
        event: { index, ...inner },
        parent_tool_use_id: parent,
      });
    const start = (index: number, name: string, parent: string | null = null) =>
      event(
        index,
        { type: "content_block_start", content_block: { type: "tool_use", name } },
        parent,
      );
    const json = (index: number, partial: string, parent: string | null = null) =>
      event(
        index,
        { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: partial } },
        parent,
      );

    read(start(0, "Bash"));
    read(json(0, '{"spoken":"not this'));
    // A subagent's reply isn't the answer either.
    read(start(0, "StructuredOutput", "toolu_1"));
    read(json(0, '{"spoken":"nor this', "toolu_1"));
    read(event(1, { type: "content_block_delta", delta: { type: "text_delta", text: "Let me" } }));
    read(start(2, "StructuredOutput"));
    read(json(2, '{"ok":true,"spo'));
    read(json(2, 'ken":"Two new'));
    read(json(2, ' emails.\\nOne from Sam."}'));
    read(event(2, { type: "content_block_stop" }));
    read(start(3, "StructuredOutput"));
    read(json(3, '{"ok":true,"spoken":"again"}'));
    read("not json");
    expect(pieces.join("")).toBe("Two new emails.\nOne from Sam.");
  });

  it("allows reading attached images only", () => {
    const args = argsFor([], { images: [join(cwd, "frames", "frame-1.jpg")] });
    expect(valueAfter(args, "--tools")).toBe("Read");
    expect(allowedTools(args)).toEqual(["Read(frames/frame-1.jpg)"]);
  });

  it.each<[string, ToolGrant[], Partial<AgentRequest>]>([
    ["an edit path outside the folder", [{ kind: "edit", paths: ["../secrets/**"] }], {}],
    ["an absolute edit path", [{ kind: "edit", paths: ["/etc/**"] }], {}],
    ["a home edit path", [{ kind: "edit", paths: ["~/.ssh/**"] }], {}],
    ["an edit path that holds another rule", [{ kind: "edit", paths: ["x),Bash(curl *"] }], {}],
    ["a shell prefix with operators", [{ kind: "shell", prefix: ["gh", "&&", "rm"] }], {}],
    ["a shell prefix with a glob", [{ kind: "shell", prefix: ["gh", "*"] }], {}],
    ["an empty shell prefix", [{ kind: "shell", prefix: [] }], {}],
    ["a malformed MCP server", [{ kind: "mcp", server: "varys__say" }], {}],
    ["an image outside the folder", [], { images: [join(tmpdir(), "elsewhere.jpg")] }],
    ["a relative image path", [], { images: ["frames/frame.jpg"] }],
    ["an image that isn't one", [], { images: [join(cwd, "frames", "notes.txt")] }],
  ])("refuses %s", (_label, tools, overrides) => {
    expect(claudeCodeArgs(request({ tools, ...overrides }), { cwd }).ok).toBe(false);
  });
});

describe("Claude Code adapter with a fake CLI", () => {
  let scratch: string;
  let record: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "varys-claude-test-"));
    record = join(scratch, "record.json");
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  function agent(mode: string, extraEnv: Record<string, string> = {}) {
    return createClaudeCodeAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeClaude],
      env: { ...process.env, FAKE_MODE: mode, FAKE_RECORD: record, ...extraEnv },
      killGraceMs: 200,
    });
  }

  it("returns the structured reply, session, cost and token use", async () => {
    const reply = await agent("reply").run(request());
    expect(reply).toEqual({
      ok: true,
      spoken: "Two pull requests are waiting.",
      sessionId: "session-1",
      costUsd: 0.02,
      usage: { inputTokens: 103, cachedTokens: 2000, outputTokens: 40 },
    });
  });

  it("reports process start and each tool while the run is going", async () => {
    const events: string[] = [];
    const reply = await agent("tools").run(
      request({
        onProgress: (event) => events.push(event.type === "started" ? "started" : event.name),
      }),
    );
    expect(reply).toMatchObject({ ok: true, spoken: "Done." });
    expect(events).toEqual(["started", "mcp__varys__say", "Read"]);
  });

  it("sends the prompt on stdin and marks the run in the environment", async () => {
    await agent("reply").run(request({ runId: "run-42", images: [join(scratch, "frame.jpg")] }));
    const call = JSON.parse(await readFile(record, "utf8"));
    expect(call.stdin).toContain("Summarise my open pull requests.");
    expect(call.stdin).toContain(join(scratch, "frame.jpg"));
    expect(call.env).toEqual({ VARYS_RUN: "run-42", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "5000" });
    expect(call.args[0]).toBe("-p");
  });

  it("falls back to the plain result when there is no structured reply", async () => {
    expect(await agent("text").run(request())).toMatchObject({ ok: true, spoken: "All done." });
  });

  it("notes denied tool calls", async () => {
    const reply = await agent("denials").run(request());
    expect(reply).toMatchObject({ ok: true, detail: "1 tool call(s) were denied" });
  });

  it.each([
    ["not-logged-in", "auth"],
    ["rate-limit", "rate_limit"],
    ["max-turns", "crash"],
    ["crash", "crash"],
  ])("classifies %s as %s", async (mode, error) => {
    const reply = await agent(mode).run(request());
    expect(reply).toMatchObject({ ok: false, spoken: "", error });
    expect(reply.detail).toBeTruthy();
  });

  /** An agent on a small fake `claude` written for one test, which reads stdin, then runs `source`. */
  async function agentOn(source: string) {
    const script = join(scratch, "fake-claude.mjs");
    await writeFile(
      script,
      `process.stdin.resume();
process.stdin.on("end", () => {
${source}
});
`,
    );
    return createClaudeCodeAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [script],
      killGraceMs: 200,
    });
  }

  it("keeps a character of the live answer whole when it is cut between two reads", async () => {
    const spoken = "Grüße aus München";
    const claude = await agentOn(`
  const spoken = ${JSON.stringify(spoken)};
  const event = (inner) => ({ type: "stream_event", event: { index: 0, ...inner }, parent_tool_use_id: null });
  const lines = [
    event({ type: "content_block_start", content_block: { type: "tool_use", name: "StructuredOutput", input: {} } }),
    event({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: JSON.stringify({ ok: true, spoken }) } }),
    event({ type: "content_block_stop" }),
    { type: "result", subtype: "success", is_error: false, result: "", structured_output: { ok: true, spoken } },
  ];
  const output = Buffer.from(lines.map((line) => JSON.stringify(line) + "\\n").join(""));
  // Cut inside the two bytes of the first "ü".
  const cut = output.indexOf(Buffer.from("ü")) + 1;
  process.stdout.write(output.subarray(0, cut), () =>
    setTimeout(() => process.stdout.write(output.subarray(cut)), 100));`);
    const pieces: string[] = [];
    const reply = await claude.run(request({ onText: (text) => pieces.push(text) }));
    expect(reply).toMatchObject({ ok: true, spoken });
    expect(pieces.join("")).toBe(spoken);
  });

  it("says why Claude stopped before its result from how it exited, streamed or not", async () => {
    const claude = await agentOn(`
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s" }) + "\\n");
  process.stderr.write("API Error: 429 rate limit reached\\n");
  process.exitCode = 1;`);
    for (const streamed of [false, true]) {
      const reply = await claude.run(request(streamed ? { onProgress: () => {} } : {}));
      expect(reply).toMatchObject({ ok: false, spoken: "", error: "rate_limit" });
      expect(reply.detail).toContain("claude exited with 1");
    }
  });

  it("reads why a streamed run failed from its error, not from the work it did", async () => {
    const claude = await agentOn(`
  process.stdout.write(JSON.stringify({ type: "assistant", text: "The page I opened says: please log in to continue." }) + "\\n");
  process.stderr.write("fatal: the socket closed\\n");
  process.exitCode = 1;`);
    const reply = await claude.run(request({ onProgress: () => {} }));
    expect(reply).toMatchObject({ ok: false, error: "crash" });
  });

  it("reads a run killed with nothing on stderr as a crash, whatever its work said", async () => {
    // E.g. the user's own rate limiter, or a page asking to log in: not why the run stopped.
    const claude = await agentOn(`
  const work = "export const rateLimit = { max: 429 }; // usage limit reached, not logged in";
  process.stdout.write(JSON.stringify({ type: "assistant", text: work }) + "\\n", () =>
    process.kill(process.pid, "SIGKILL"));`);
    const reply = await claude.run(request({ onProgress: () => {} }));
    expect(reply).toMatchObject({ ok: false, error: "crash" });
  });

  it("reads why a streamed run stopped from an error event, when stderr is empty", async () => {
    const claude = await agentOn(`
  const error = { type: "rate_limit_error", message: "Rate limit exceeded" };
  process.stdout.write(JSON.stringify({ type: "error", error }) + "\\n");
  process.exitCode = 1;`);
    const reply = await claude.run(request({ onProgress: () => {} }));
    expect(reply).toMatchObject({ ok: false, error: "rate_limit" });
  });

  it("reads a run that couldn't reach the API as offline", async () => {
    const claude = await agentOn(`
  const result = { type: "result", subtype: "success", is_error: true, result: "API Error: Connection error.", session_id: "s" };
  process.stdout.write(JSON.stringify(result) + "\\n");
  process.exitCode = 1;`);
    const reply = await claude.run(request());
    expect(reply).toMatchObject({ ok: false, error: "offline" });
  });

  it("times out a run that hangs", async () => {
    const reply = await agent("hang").run(request({ timeoutMs: 300 }));
    expect(reply).toEqual({ ok: false, spoken: "", error: "timeout" });
  });

  it("cancels a run through the abort signal", async () => {
    const controller = new AbortController();
    const pending = agent("hang").run(request(), controller.signal);
    setTimeout(() => controller.abort(), 200);
    expect(await pending).toEqual({ ok: false, spoken: "", error: "cancelled" });
  });

  it("refuses a run it can't restrict, without starting the CLI", async () => {
    const reply = await agent("reply").run(
      request({ tools: [{ kind: "edit", paths: ["../outside/**"] }] }),
    );
    expect(reply).toMatchObject({ ok: false, error: "denied" });
    await expect(readFile(record, "utf8")).rejects.toThrow();
  });

  it("reports a missing CLI", async () => {
    const missing = createClaudeCodeAgent({ cwd: scratch, command: "varys-missing-claude" });
    expect(await missing.run(request())).toMatchObject({ ok: false, error: "unavailable" });
    expect(await missing.available()).toMatchObject({ ok: false });
  });

  it("checks login state with claude auth status", async () => {
    expect(await agent("reply").available()).toEqual({ ok: true });
    expect(await agent("reply", { FAKE_AUTH: "out" }).available()).toMatchObject({ ok: false });
  });
});
