// Stands in for `claude` in tests. Behaviour is chosen with FAKE_MODE; FAKE_RECORD names a file
// that receives the arguments, stdin and relevant environment of the call.
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? "reply";

if (args[0] === "auth") {
  const loggedIn = process.env.FAKE_AUTH !== "out";
  process.stdout.write(
    `${JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none" })}\n`,
  );
  process.exit(loggedIn ? 0 : 1);
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  if (process.env.FAKE_RECORD) {
    const env = {
      VARYS_RUN: process.env.VARYS_RUN,
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS,
    };
    writeFileSync(
      process.env.FAKE_RECORD,
      JSON.stringify({ args, stdin, env, cwd: process.cwd() }),
    );
  }
  respond();
});

function result(fields) {
  process.stdout.write(
    `${JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      session_id: "session-1",
      total_cost_usd: 0.02,
      usage: {
        input_tokens: 3,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 2000,
        output_tokens: 40,
      },
      permission_denials: [],
      ...fields,
    })}\n`,
  );
}

function respond() {
  switch (mode) {
    case "reply":
      result({ structured_output: { ok: true, spoken: "Two pull requests are waiting." } });
      break;
    case "tools":
      process.stdout.write(
        `${JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", name: "mcp__varys__say" },
              { type: "tool_use", name: "Read" },
            ],
          },
        })}\n`,
      );
      result({ structured_output: { ok: true, spoken: "Done." } });
      break;
    case "text":
      result({ result: "All done." });
      break;
    case "denials":
      result({
        structured_output: { ok: true, spoken: "Done." },
        permission_denials: [{ tool_name: "Bash" }],
      });
      break;
    case "not-logged-in":
      result({ is_error: true, result: "Not logged in · Please run /login" });
      process.exitCode = 1;
      break;
    case "rate-limit":
      result({ is_error: true, result: "Claude AI usage limit reached" });
      process.exitCode = 1;
      break;
    case "max-turns":
      result({ subtype: "error_max_turns", is_error: true });
      process.exitCode = 1;
      break;
    case "crash":
      process.stderr.write("something went badly wrong\n");
      process.exitCode = 2;
      break;
    case "hang":
      setInterval(() => {}, 1000);
      process.on("SIGINT", () => process.exit(130));
      break;
    default:
      process.stderr.write(`unknown FAKE_MODE ${mode}\n`);
      process.exitCode = 64;
  }
}
