import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askFirstMatcher } from "../../src/agents/ask-first.js";
import { createCodexAgent } from "../../src/agents/codex.js";
import {
  codexArgs,
  codexAskYourselfNote,
  codexModel,
  codexPrompt,
  codexRunHooks,
  codexSandboxNote,
  codexServersIn,
  registeredCodexServers,
} from "../../src/agents/codex-args.js";
import { sessionHooks } from "../../src/agents/codex-hooks.js";
import { codexReply, codexToolCall } from "../../src/agents/codex-output.js";
import { codexItemTool } from "../../src/agents/codex-session.js";
import type { AgentRequest, ToolGrant } from "../../src/core/providers.js";
import { isVarysTool } from "../../src/core/varys-tools.js";

const fakeCodex = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const cwd = join(tmpdir(), "varys-agent-home");
const files = { schemaPath: "/tmp/schema.json", outputPath: "/tmp/out.txt" };

function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    runId: "run-1",
    prompt: "Is the build green?",
    tools: [],
    persist: false,
    timeoutMs: 10_000,
    ...overrides,
  };
}

function argsFor(tools: ToolGrant[], overrides: Partial<AgentRequest> = {}): string[] {
  const built = codexArgs(request({ tools, ...overrides }), { cwd }, files);
  if (!built.ok) {
    throw new Error(built.reason);
  }
  return built.args;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function configValues(args: string[]): string[] {
  return args.flatMap((arg, index) => (args[index - 1] === "-c" ? [arg] : []));
}

describe("codexArgs", () => {
  it("runs exec read-only with JSON events, a reply schema and no approvals", () => {
    const args = argsFor([]);
    expect(args.slice(0, 5)).toEqual(["exec", "--cd", cwd, "--sandbox", "read-only"]);
    expect(args).toContain("--json");
    expect(args).toContain("--skip-git-repo-check");
    expect(args).toContain("--ephemeral");
    expect(valueAfter(args, "--output-schema")).toBe(files.schemaPath);
    expect(valueAfter(args, "--output-last-message")).toBe(files.outputPath);
    expect(configValues(args)).toEqual(['approval_policy="never"', 'web_search="disabled"']);
  });

  it("reads the prompt from stdin", () => {
    const args = argsFor([{ kind: "read" }]);
    expect(args).not.toContain("Is the build green?");
    expect(args).not.toContain("-");
  });

  it("makes the working folder writable for edit grants", () => {
    expect(valueAfter(argsFor([{ kind: "edit", paths: ["memory/**"] }]), "--sandbox")).toBe(
      "workspace-write",
    );
  });

  it("runs a user grant outside the sandbox, as Claude Code runs, with web search as configured", () => {
    const args = argsFor([{ kind: "user" }]);
    expect(valueAfter(args, "--sandbox")).toBe("danger-full-access");
    expect(configValues(args)).toEqual([
      'approval_policy="on-request"',
      'approvals_reviewer="auto_review"',
    ]);
    const writable = argsFor([{ kind: "user" }, { kind: "edit", paths: ["memory/**"] }]);
    expect(valueAfter(writable, "--sandbox")).toBe("danger-full-access");
  });

  it("enables web search and limits MCP tools", () => {
    const args = argsFor([{ kind: "web" }, { kind: "mcp", server: "varys", tools: ["say"] }]);
    expect(configValues(args)).toEqual([
      'approval_policy="never"',
      'web_search="live"',
      'mcp_servers.varys.enabled_tools=["say"]',
    ]);
  });

  it("tells Varys's server which run it serves, and lets its tools run without asking", () => {
    const varysMcp = ["/usr/local/bin/node", "/opt/varys/dist/cli/main.js", "mcp"];
    const built = codexArgs(request({ tools: [{ kind: "read" }] }), { cwd, varysMcp }, files);
    expect(built.ok && configValues(built.args).slice(2)).toEqual([
      'mcp_servers.varys.command="/usr/local/bin/node"',
      'mcp_servers.varys.args=["/opt/varys/dist/cli/main.js","mcp"]',
      'mcp_servers.varys.env_vars=["VARYS_RUN","VARYS_USER_TOOLS"]',
      'mcp_servers.varys.default_tools_approval_mode="approve"',
    ]);
  });

  it("lets a granted server's tools run without asking, when the user's Codex has it", () => {
    const tools: ToolGrant[] = [
      { kind: "mcp", server: "calendar" },
      { kind: "mcp", server: "notes", tools: ["search"] },
    ];
    const built = codexArgs(request({ tools }), { cwd }, files, new Set(["calendar", "notes"]));
    expect(built.ok && configValues(built.args).slice(2)).toEqual([
      'mcp_servers.calendar.default_tools_approval_mode="approve"',
      'mcp_servers.notes.enabled_tools=["search"]',
      'mcp_servers.notes.default_tools_approval_mode="approve"',
    ]);
    // Codex refuses a whole config that names a server without its command.
    expect(configValues(argsFor(tools.slice(0, 1))).join(" ")).not.toContain("calendar");
  });

  it("tells only runs with commands that the sandbox hides the network and apps", () => {
    const commands = codexPrompt(request({ tools: [{ kind: "shell", prefix: ["gh"] }] }));
    expect(commands).toMatch(/with errors like "Can't get application"/);
    expect(commands).toMatch(/never that the site is down or the app is missing/);
    expect(codexPrompt(request({ tools: [{ kind: "user" }] }))).not.toMatch(/sandbox/);
    expect(codexPrompt(request({ tools: [{ kind: "read" }] }))).not.toMatch(/sandbox/);
  });

  it("gives only runs with the user's tools the hook that asks before ask-first steps", () => {
    const approve = "varys approve --source codex";
    expect(codexRunHooks([{ kind: "user" }], approve)).toEqual([
      { event: "PreToolUse", matcher: askFirstMatcher(), command: approve },
    ]);
    expect(codexRunHooks([{ kind: "read" }, { kind: "web" }], approve)).toEqual([]);
    expect(codexRunHooks([{ kind: "user" }], undefined)).toEqual([]);
  });

  it("passes a run's hooks and their trust as inline TOML, which Codex reads as config", () => {
    const hooks = codexRunHooks([{ kind: "user" }], "varys approve --source codex");
    const config = {
      ...sessionHooks(hooks),
      "hooks.state": { "/<session-flags>/config.toml:pre_tool_use:0:0": { trusted_hash: "h" } },
    };
    const built = codexArgs(
      request({ tools: [{ kind: "user" }] }),
      { cwd },
      files,
      new Set(),
      config,
    );
    if (!built.ok) throw new Error(built.reason);
    expect(configValues(built.args)).toContain(
      `hooks.PreToolUse=[{"matcher" = ${JSON.stringify(askFirstMatcher())}, "hooks" = [{"type" = "command", "command" = "varys approve --source codex", "timeout" = 600}]}]`,
    );
    expect(configValues(built.args)).toContain(
      'hooks.state={"/<session-flags>/config.toml:pre_tool_use:0:0" = {"trusted_hash" = "h"}}',
    );
  });

  it("tells a run with the user's tools to ask itself when Varys can't ask out loud for it", () => {
    const own = request({ tools: [{ kind: "user" }] });
    expect(codexPrompt(own)).toContain(codexAskYourselfNote);
    expect(codexPrompt(own, undefined, true)).not.toContain(codexAskYourselfNote);
    expect(codexPrompt(request({ tools: [{ kind: "read" }] }))).not.toContain(codexAskYourselfNote);
  });

  it("runs a routine's commands as a guide, with Codex's reviewer judging the rest", () => {
    const tools: ToolGrant[] = [{ kind: "shell", prefix: ["gh", "pr", "list"] }];
    const args = argsFor(tools);
    expect(valueAfter(args, "--sandbox")).toBe("read-only");
    expect(configValues(args).slice(0, 2)).toEqual([
      'approval_policy="on-request"',
      'approvals_reviewer="auto_review"',
    ]);
    const prompt = codexPrompt(request({ tools }));
    expect(prompt).toContain("meant to do its work with these commands: `gh pr list`");
    // The sandbox has no network, so a command that needs it is run again outside, if allowed.
    expect(prompt).toContain(codexSandboxNote);
    expect(codexSandboxNote).toMatch(/needs the network.*asking to leave the sandbox/s);
  });

  it("attaches images before the other options", () => {
    const image = join(cwd, "frames", "frame-1.jpg");
    const args = argsFor([], { images: [image] });
    expect(args.slice(5, 8)).toEqual(["--image", image, "--json"]);
  });

  it("prefers the routine model over the configured one", () => {
    const built = codexArgs(request({ model: "gpt-5.4-mini" }), { cwd, model: "gpt-5.4" }, files);
    expect(built.ok && valueAfter(built.args, "--model")).toBe("gpt-5.4-mini");
  });

  it("passes over a model only Claude Code knows, as in the starter routines", () => {
    const configured = codexArgs(request({ model: "haiku" }), { cwd, model: "gpt-5.4" }, files);
    expect(configured.ok && valueAfter(configured.args, "--model")).toBe("gpt-5.4");
    const unset = codexArgs(request({ model: "claude-sonnet-4-5" }), { cwd }, files);
    expect(unset.ok && unset.args).not.toContain("--model");
    expect(codexModel("Opus", undefined)).toBeUndefined();
  });

  it("ignores reasoning and names the first real tool", () => {
    expect(
      codexToolCall(
        JSON.stringify({ type: "item.started", item: { type: "reasoning", text: "thinking" } }),
      ),
    ).toBeUndefined();
    const say = codexToolCall(
      JSON.stringify({
        type: "item.started",
        item: { type: "mcp_tool_call", server: "varys", tool: "say" },
      }),
    )?.name;
    // Named as a session names it, so Varys knows its own tools whichever way Codex ran.
    expect(say).toBe("mcp__varys__say");
    expect(say).toBe(codexItemTool({ type: "mcpToolCall", server: "varys", tool: "say" })?.name);
    expect(isVarysTool(say ?? "")).toBe(true);
  });

  it("resumes a session with the prompt on stdin", () => {
    const args = argsFor([], { resumeSessionId: "thread-9", persist: true });
    expect(args.slice(0, 6)).toEqual(["exec", "--cd", cwd, "--sandbox", "read-only", "resume"]);
    expect(args.slice(-2)).toEqual(["thread-9", "-"]);
    expect(args).not.toContain("--ephemeral");
  });

  it.each<[string, ToolGrant[]]>([
    ["shell grants with another rule in them", [{ kind: "shell", prefix: ["gh;rm"] }]],
    ["browser grants", [{ kind: "browser" }]],
    ["edit paths outside the folder", [{ kind: "edit", paths: ["../x/**"] }]],
    ["edit paths that hold another rule", [{ kind: "edit", paths: ["notes/**,../x"] }]],
    ["malformed MCP tool names", [{ kind: "mcp", server: "varys", tools: ["say;rm"] }]],
  ])("refuses %s", (_label, tools) => {
    expect(codexArgs(request({ tools }), { cwd }, files).ok).toBe(false);
  });
});

describe("registered Codex servers", () => {
  it("reads every server table, bare or quoted, and nothing else", () => {
    const config = [
      'model = "gpt-5.4"',
      "[mcp_servers.calendar]",
      'command = "node"',
      "[mcp_servers.calendar.env]",
      '[ mcp_servers."home-hub" ]',
      "[mcp_servers.notes.tools.search]",
      "# [mcp_servers.commented]",
      "[profiles.mcp_servers]",
    ].join("\n");
    expect([...codexServersIn(config)].sort()).toEqual(["calendar", "home-hub", "notes"]);
  });

  it("reads config.toml under CODEX_HOME, and none when there is none", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-codex-home-"));
    try {
      expect(registeredCodexServers({ CODEX_HOME: home }).size).toBe(0);
      await writeFile(join(home, "config.toml"), '[mcp_servers.calendar]\ncommand = "node"\n');
      expect([...registeredCodexServers({ CODEX_HOME: home })]).toEqual(["calendar"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("codexReply", () => {
  it("reads a failure from stderr, not from the work in the events", () => {
    const work = {
      type: "item.completed",
      item: { type: "agent_message", text: "Fixed the login form" },
    };
    const result = {
      exitCode: 1,
      signal: null,
      stdout: `${JSON.stringify(work)}\n`,
      stderr: "thread 'main' panicked\n",
      timedOut: false,
      aborted: false,
    };
    expect(codexReply(result, undefined)).toMatchObject({ ok: false, error: "crash" });
    expect(codexReply({ ...result, stderr: "Error: not logged in" }, undefined).error).toBe("auth");
    const offline = "error sending request for url (https://api.openai.com/v1/responses)";
    expect(codexReply({ ...result, stderr: offline }, undefined).error).toBe("offline");
  });
});

describe("Codex adapter with a fake CLI", () => {
  let scratch: string;
  let record: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "varys-codex-test-"));
    record = join(scratch, "record.json");
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  function agent(mode: string, extraEnv: Record<string, string> = {}) {
    return createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeCodex],
      env: { ...process.env, FAKE_MODE: mode, FAKE_RECORD: record, ...extraEnv },
      killGraceMs: 200,
    });
  }

  it("returns the structured reply and thread id", async () => {
    expect(await agent("reply").run(request())).toEqual({
      ok: true,
      spoken: "The build is green.",
      sessionId: "thread-1",
      usage: { inputTokens: 6, cachedTokens: 4, outputTokens: 5 },
    });
  });

  it("reports process start and each tool while the run is going", async () => {
    const events: string[] = [];
    const reply = await agent("tools").run(
      request({
        onProgress: (event) => events.push(event.type === "started" ? "started" : event.name),
      }),
    );
    expect(reply).toMatchObject({ ok: true, spoken: "The build is green." });
    expect(events).toEqual(["started", "mcp__varys__say", "shell"]);
  });

  it("keeps a character of a tool's input whole when it is cut between two reads", async () => {
    const script = join(scratch, "fake-codex.mjs");
    await writeFile(
      script,
      `process.stdin.resume();
process.stdin.on("end", () => {
  const item = { type: "command_execution", command: "grep -r Grüße ." };
  const output = Buffer.from(JSON.stringify({ type: "item.started", item }) + "\\n");
  // Cut inside the two bytes of "ü".
  const cut = output.indexOf(Buffer.from("ü")) + 1;
  process.stdout.write(output.subarray(0, cut), () =>
    setTimeout(() => process.stdout.write(output.subarray(cut)), 100));
});
`,
    );
    const codex = createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [script],
      killGraceMs: 200,
    });
    const inputs: (string | undefined)[] = [];
    await codex.run(
      request({ onProgress: (event) => event.type === "tool" && inputs.push(event.input) }),
    );
    expect(inputs).toEqual(["grep -r Grüße ."]);
  });

  it("asks out loud before ask-first steps in a run with the user's tools, trusted as Codex says", async () => {
    const approve = "varys approve --source codex";
    const codex = createCodexAgent({
      cwd: scratch,
      command: process.execPath,
      commandArgs: [fakeCodex],
      env: { ...process.env, FAKE_MODE: "reply", FAKE_RECORD: record },
      killGraceMs: 200,
      approveCommand: approve,
    });
    expect(codex.asksAloud).toBe(true);
    await codex.run(request({ tools: [{ kind: "user" }] }));
    const call = JSON.parse(await readFile(record, "utf8"));
    const config = configValues(call.args);
    expect(config.find((value) => value.startsWith("hooks.PreToolUse="))).toContain(approve);
    // The hash Codex listed for the hook given with -c, under the key it listed.
    expect(config).toContain(
      `hooks.state={"/<session-flags>/config.toml:preToolUse:0:0" = {"trusted_hash" = "sha256:${approve}"}}`,
    );
    expect(call.stdin).not.toContain(codexAskYourselfNote);
  });

  it("asks nothing in a run without the user's tools, and tells a run Codex won't hook to ask itself", async () => {
    // A Codex that can't say how it trusts hooks, as one too old for them.
    const broken = join(scratch, "old-codex.mjs");
    await writeFile(
      broken,
      `if (process.argv.includes("app-server")) process.exit(1);
await import(${JSON.stringify(pathToFileURL(fakeCodex).href)});
`,
    );
    const codex = (script: string) =>
      createCodexAgent({
        cwd: scratch,
        command: process.execPath,
        commandArgs: [script],
        env: { ...process.env, FAKE_MODE: "reply", FAKE_RECORD: record },
        killGraceMs: 200,
        approveCommand: "varys approve --source codex",
      });
    await codex(fakeCodex).run(request({ tools: [{ kind: "read" }] }));
    expect(JSON.parse(await readFile(record, "utf8")).args.join(" ")).not.toContain("hooks.");
    await codex(broken).run(request({ tools: [{ kind: "user" }] }));
    const call = JSON.parse(await readFile(record, "utf8"));
    expect(call.args.join(" ")).not.toContain("hooks.");
    expect(call.stdin).toContain(codexAskYourselfNote);
  });

  it("writes the reply schema, sends the prompt on stdin and marks the run", async () => {
    await agent("reply").run(request({ runId: "run-7" }));
    const call = JSON.parse(await readFile(record, "utf8"));
    expect(call.schema).toMatchObject({ additionalProperties: false, required: ["ok", "spoken"] });
    expect(call.stdin).toContain("Is the build green?");
    expect(call.env).toEqual({ VARYS_RUN: "run-7" });
  });

  it("falls back to the plain final message", async () => {
    expect(await agent("text").run(request())).toMatchObject({
      ok: true,
      spoken: "Finished the task.",
    });
  });

  it("classifies a failed turn", async () => {
    expect(await agent("failed").run(request())).toMatchObject({
      ok: false,
      error: "rate_limit",
      sessionId: "thread-1",
    });
  });

  it("says which model the service turned down", async () => {
    const reply = await agent("unknown-model").run(request({ model: "gpt-6-luna" }));
    expect(reply).toMatchObject({ ok: false, error: "model", model: "gpt-6-luna" });
    // Codex's own setting, which Varys doesn't know.
    expect(await agent("unknown-model").run(request())).not.toHaveProperty("model");
  });

  it("times out a run that hangs", async () => {
    expect(await agent("hang").run(request({ timeoutMs: 300 }))).toEqual({
      ok: false,
      spoken: "",
      error: "timeout",
    });
  });

  it("refuses grants it can't honour without starting the CLI", async () => {
    const reply = await agent("reply").run(request({ tools: [{ kind: "browser" }] }));
    expect(reply).toMatchObject({ ok: false, error: "denied" });
    await expect(readFile(record, "utf8")).rejects.toThrow();
  });

  it("checks login state with codex login status", async () => {
    expect(await agent("reply").available()).toEqual({ ok: true });
    expect(await agent("reply", { FAKE_AUTH: "out" }).available()).toMatchObject({ ok: false });
  });
});
