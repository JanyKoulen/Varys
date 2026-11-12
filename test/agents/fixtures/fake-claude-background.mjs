// Stands in for `claude --bg`, as Claude Code's agent view answers it. FAKE_RECORD receives each
// call's arguments and whether VARYS_RUN was set. FAKE_UNTRUSTED refuses the folder, as Claude
// Code does in one the user never opened it in. FAKE_NO_REMOTE refuses --remote-control, as it
// is refused without a Claude subscription.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_RECORD) {
  appendFileSync(
    process.env.FAKE_RECORD,
    `${JSON.stringify({ args, run: process.env.VARYS_RUN ?? null, cwd: process.cwd() })}\n`,
  );
}

if (args.includes("--bg")) {
  if (process.env.FAKE_UNTRUSTED === "1") {
    process.stderr.write(
      `Workspace not trusted. Run \`claude\` in ${process.cwd()} once and accept the trust prompt, then retry.\n`,
    );
    process.exit(1);
  }
  if (process.env.FAKE_NO_REMOTE === "1" && args.includes("--remote-control")) {
    process.stderr.write("Remote Control requires a claude.ai subscription\n");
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
