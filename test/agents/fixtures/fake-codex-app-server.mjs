// A stand-in for `codex app-server`: JSON-RPC lines on stdio, shaped like Codex 0.166's.
// Prompts steer it: "hang" never finishes (until interrupted), "hang deaf" ignores the
// interrupt too, "slow" finishes after 300 ms and folds in words steered in meanwhile,
// "fail" ends the turn failed, "unknown model" fails it as Codex 0.175 does for a model the
// service turns down, "tool" runs a command and an MCP call first, "watching" and
// "looking" call Varys's watch or look at once and finish once words are steered in.
// `hooks/list` lists the hooks in FAKE_HOOKS (JSON, as Codex lists them, without hashes);
// `config/batchWrite` trusts those whose hash it is given, as Codex's own /hooks review does.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const record = process.env.FAKE_SERVER_RECORD ?? process.env.FAKE_RECORD;
const log = { args: process.argv.slice(2), run: process.env.VARYS_RUN, requests: [] };
const save = () => record && writeFileSync(record, JSON.stringify(log));

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });

/** The hooks given with `-c hooks.<Event>=[…]`, in the inline TOML Varys writes. */
function sessionFlagHooks(args) {
  return args.flatMap((arg, index) => {
    const found = args[index - 1] === "-c" ? /^hooks\.(\w+)=(.*)$/s.exec(arg) : null;
    if (found === null || found[1] === "state") return [];
    const event = `${found[1][0].toLowerCase()}${found[1].slice(1)}`;
    const groups = JSON.parse(found[2].replace(/("(?:[^"\\]|\\.)*") = /g, "$1: "));
    return groups.flatMap((group, groupIndex) =>
      group.hooks.map((hook, hookIndex) => ({
        key: `/<session-flags>/config.toml:${event}:${groupIndex}:${hookIndex}`,
        eventName: event,
        command: hook.command,
        matcher: group.matcher ?? null,
        source: "sessionFlags",
        sourcePath: "/<session-flags>/config.toml",
      })),
    );
  });
}

/** Hooks Codex would find, each trusted once its hash is written to hooks.state. */
const hooks = [
  ...JSON.parse(process.env.FAKE_HOOKS ?? "[]"),
  ...sessionFlagHooks(process.argv.slice(2)),
].map((hook) => ({ trustStatus: "untrusted", ...hook, currentHash: `sha256:${hook.command}` }));

let threadId;
let turns = 0;
/** The running turn: { id, words: [], deaf, onSteer }. */
let active;
let total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

const textOf = (input) =>
  input
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join(" ");

function finish(turn, status, text, error = null) {
  if (active !== turn) return;
  active = undefined;
  if (text !== undefined) {
    const json = JSON.stringify({ ok: true, spoken: text });
    // The reply's JSON streams in pieces, then completes as one item.
    const half = Math.floor(json.length / 2);
    for (const delta of [json.slice(0, half), json.slice(half)]) {
      notify("item/agentMessage/delta", { threadId, turnId: turn.id, itemId: "m", delta });
    }
    notify("item/completed", {
      threadId,
      turnId: turn.id,
      item: { type: "agentMessage", id: "m", text: json, phase: null },
    });
  }
  total = {
    inputTokens: total.inputTokens + 100,
    cachedInputTokens: total.cachedInputTokens + 60,
    outputTokens: total.outputTokens + 10,
  };
  notify("thread/tokenUsage/updated", {
    threadId,
    turnId: turn.id,
    tokenUsage: { total, last: total, modelContextWindow: null },
  });
  notify("turn/completed", { threadId, turn: { id: turn.id, status, error, items: [] } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method !== undefined)
    log.requests.push({ method: message.method, params: message.params });
  save();
  const { id, method, params } = message;
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { userAgent: "fake" } });
  if (method === "hooks/list") {
    return send({
      id,
      result: { data: [{ cwd: params.cwds[0], hooks, warnings: [], errors: [] }] },
    });
  }
  if (method === "config/batchWrite") {
    for (const edit of params.edits) {
      if (edit.keyPath !== "hooks.state") continue;
      for (const hook of hooks) {
        const trusted = edit.value[hook.key]?.trusted_hash;
        if (trusted !== undefined)
          hook.trustStatus = trusted === hook.currentHash ? "trusted" : "modified";
      }
    }
    return send({ id, result: { status: "ok" } });
  }
  if (method === "thread/start" || method === "thread/resume") {
    if (method === "thread/resume" && params.threadId === "gone") {
      return send({ id, error: { code: -32600, message: "no rollout found" } });
    }
    threadId = method === "thread/resume" ? params.threadId : "thread-1";
    // Codex answers with the model the thread runs: the one asked for, else its own setting.
    return send({ id, result: { thread: { id: threadId }, model: params.model ?? "gpt-5.5" } });
  }
  if (method === "turn/start") {
    turns += 1;
    const words = textOf(params.input);
    const turn = { id: `turn-${turns}`, words: [], deaf: /deaf/.test(words) };
    active = turn;
    send({ id, result: { turn: { id: turn.id, status: "inProgress" } } });
    notify("turn/started", { threadId, turn: { id: turn.id, status: "inProgress" } });
    if (/unknown model/.test(words)) {
      const error = {
        message: "The model `gpt-6-luna` does not exist or you do not have access to it.",
        codexErrorInfo: "modelNotFound",
        additionalDetails: null,
      };
      notify("error", { error, willRetry: false, threadId, turnId: turn.id });
      return finish(turn, "failed", undefined, error);
    }
    if (/hang/.test(words)) return;
    if (/fail/.test(words)) {
      return finish(turn, "failed", undefined, {
        message: "usage limit reached",
        additionalDetails: null,
      });
    }
    if (/watching|looking/.test(words)) {
      const tool = /watching/.test(words) ? "watch" : "look";
      const item = { type: "mcpToolCall", id: "v", server: "varys", tool, arguments: {} };
      notify("item/started", { threadId, turnId: turn.id, item });
      const answer = `Turn ${turns}: ${words}`;
      turn.onSteer = () => finish(turn, "completed", [answer, ...turn.words].join(" + "));
      return;
    }
    if (/tool/.test(words)) {
      notify("item/started", {
        threadId,
        turnId: turn.id,
        item: { type: "commandExecution", id: "c", command: "ls -la" },
      });
      notify("item/started", {
        threadId,
        turnId: turn.id,
        item: {
          type: "mcpToolCall",
          id: "t",
          server: "calendar",
          tool: "list_events",
          arguments: {},
        },
      });
    }
    if (/slow/.test(words)) {
      setTimeout(
        () => finish(turn, "completed", [`Turn ${turns}: ${words}`, ...turn.words].join(" + ")),
        300,
      );
      return;
    }
    return finish(turn, "completed", `Turn ${turns}: ${words}`);
  }
  if (method === "turn/steer") {
    if (active === undefined || active.id !== params.expectedTurnId) {
      return send({ id, error: { code: -32600, message: "no active turn to steer" } });
    }
    active.words.push(textOf(params.input));
    send({ id, result: { turnId: active.id } });
    return active.onSteer?.();
  }
  if (method === "turn/interrupt") {
    if (active === undefined)
      return send({ id, error: { code: -32600, message: "no active turn" } });
    if (active.deaf) return;
    const turn = active;
    send({ id, result: {} });
    return finish(turn, "interrupted");
  }
  send({ id, error: { code: -32601, message: `unknown ${method}` } });
});
