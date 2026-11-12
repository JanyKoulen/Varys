// Stands in for `claude --bg` and `claude agents --json`, as Claude Code's agent view answers
// them. FAKE_RECORD receives each call's arguments and whether VARYS_RUN was set. FAKE_UNTRUSTED
// refuses the folder, as Claude Code does in one the user never opened it in.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_RECORD) {
  appendFileSync(
    process.env.FAKE_RECORD,
    `${JSON.stringify({ args, run: process.env.VARYS_RUN ?? null, cwd: process.cwd() })}\n`,
  );
}

if (args[0] === "agents") {
  const cwd = args[args.indexOf("--cwd") + 1];
  process.stdout.write(
    JSON.stringify([
      {
        id: "0ld0ld00",
        cwd,
        kind: "background",
        sessionId: "0ld0ld00-1111-2222-3333-444444444444",
      },
      {
        id: "7c5dcf5d",
        cwd,
        kind: "background",
        sessionId: "7c5dcf5d-aaaa-bbbb-cccc-dddddddddddd",
      },
    ]),
  );
  process.exit(0);
}

if (args.includes("--bg")) {
  if (process.env.FAKE_UNTRUSTED === "1") {
    process.stderr.write(
      `Workspace not trusted. Run \`claude\` in ${process.cwd()} once and accept the trust prompt, then retry.\n`,
    );
    process.exit(1);
  }
  const name = args.includes("--name") ? ` · ${args[args.indexOf("--name") + 1]}` : "";
  process.stdout.write(
    `backgrounded · 7c5dcf5d${name}\n  claude agents             list sessions\n  claude attach 7c5dcf5d    open in this terminal\n`,
  );
  process.exit(0);
}

process.stderr.write(`error: unknown option '${args[0]}'\n`);
process.exit(1);
