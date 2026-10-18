// Stands in for a long-lived `claude -p --input-format stream-json`. Each user message gets one
// result; a message containing "hang" gets none and "die" ends the process. FAKE_RECORD
// receives the arguments.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_RECORD) {
  writeFileSync(
    process.env.FAKE_RECORD,
    JSON.stringify({ args: process.argv.slice(2), run: process.env.VARYS_RUN }),
  );
}

let turn = 0;
const write = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
write({ type: "system", subtype: "init" });
createInterface({ input: process.stdin }).on("line", (line) => {
  const content = JSON.parse(line).message.content;
  if (content.includes("die")) process.exit(3);
  if (content.includes("hang")) return;
  turn += 1;
  write({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Read", input: {} }] },
  });
  write({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    session_id: "session-1",
    structured_output: { ok: true, spoken: `Turn ${turn}: ${content}` },
  });
});
