// A command-line agent for tests: prints some work, then its answer as the last paragraph.
// The request comes as the last argument, or on stdin when there is none.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = args[0];
const prompt = args.length > 1 ? args.at(-1) : readFileSync(0, "utf8");
const first = prompt.split("\n")[0];

if (mode === "fail") {
  process.stderr.write("Error: not logged in\n");
  process.exit(1);
}
if (mode === "json") {
  process.stdout.write(`thinking…\n${JSON.stringify({ ok: true, spoken: `Done: ${first}` })}\n`);
  process.exit(0);
}
process.stdout.write("\u001b[2mReading files…\u001b[0m\n");
process.stdout.write(`session: s-${process.env.VARYS_RUN}\n\n`);
process.stdout.write(`You asked: ${first}\nIt is done.\n`);
