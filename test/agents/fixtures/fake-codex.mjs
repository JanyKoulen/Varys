// Stands in for `codex` in tests. Behaviour is chosen with FAKE_MODE; FAKE_RECORD names a file
// that receives the arguments, stdin and relevant environment of the call. With `app-server`
// it is fake-codex-app-server.mjs, recording to FAKE_SERVER_RECORD.
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? "reply";

if (args[0] === "login") {
  const loggedIn = process.env.FAKE_AUTH !== "out";
  process.stdout.write(loggedIn ? "Logged in using ChatGPT\n" : "Not logged in\n");
  process.exit(loggedIn ? 0 : 1);
}

function optionValue(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

// `codex app-server`, which Varys asks how to trust a run's hooks.
if (args.includes("app-server")) await import("./fake-codex-app-server.mjs");

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  if (args.includes("app-server")) return;
  if (process.env.FAKE_RECORD) {
    const schemaPath = optionValue("--output-schema");
    const schema = schemaPath ? JSON.parse(readFileSync(schemaPath, "utf8")) : undefined;
    const env = { VARYS_RUN: process.env.VARYS_RUN };
    writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ args, stdin, env, schema }));
  }
  respond();
});

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function finalMessage(text) {
  emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } });
  emit({
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5 },
  });
  writeFileSync(optionValue("--output-last-message"), text);
}

function respond() {
  emit({ type: "thread.started", thread_id: "thread-1" });
  emit({ type: "turn.started" });
  switch (mode) {
    case "reply":
      finalMessage(JSON.stringify({ ok: true, spoken: "The build is green." }));
      break;
    case "tools":
      emit({ type: "item.started", item: { id: "item_0", type: "reasoning", text: "thinking" } });
      emit({
        type: "item.started",
        item: { id: "item_1", type: "mcp_tool_call", server: "varys", tool: "say" },
      });
      emit({
        type: "item.started",
        item: { id: "item_2", type: "command_execution", command: "ls" },
      });
      finalMessage(JSON.stringify({ ok: true, spoken: "The build is green." }));
      break;
    case "text":
      finalMessage("Finished the task.");
      break;
    case "failed":
      emit({ type: "turn.failed", error: { message: "You've hit your usage limit." } });
      process.exitCode = 1;
      break;
    case "unknown-model": {
      // What Codex 0.175 prints when the service turns the model down.
      const message = "The model `gpt-6-luna` does not exist or you do not have access to it.";
      emit({ type: "error", message });
      emit({ type: "turn.failed", error: { message } });
      process.exitCode = 1;
      break;
    }
    case "hang":
      setInterval(() => {}, 1000);
      process.on("SIGINT", () => process.exit(130));
      break;
    default:
      process.stderr.write(`unknown FAKE_MODE ${mode}\n`);
      process.exitCode = 64;
  }
}
