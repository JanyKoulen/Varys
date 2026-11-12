// Plays tapes of your own conversations again in the tests, to see how Varys does with them now.
//
//   npm run replay                   the newest tape
//   npm run replay -- --all          every tape (Varys keeps a week of them)
//   npm run replay -- FILE...        these tapes
//
// `varys start` records a tape of each run in ~/.varys/tapes: when speech was heard, what the
// live voice sent and where your words went, never the audio. Set "tapes": false under
// "conversation" in ~/.varys/config.json to record nothing. Tapes hold what you said, so they
// stay on this computer: never commit one. test/sim/tapes holds tapes written by hand instead.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const home = process.env.VARYS_HOME || join(homedir(), ".varys");
const dir = join(home, "tapes");

let files = args.filter((arg) => !arg.startsWith("--")).map((file) => resolve(file));
if (files.length === 0) {
  let names = [];
  try {
    names = readdirSync(dir)
      .filter((name) => name.startsWith("tape-") && name.endsWith(".jsonl"))
      .sort();
  } catch {}
  if (names.length === 0) {
    console.error(`No tapes in ${dir} yet: run \`varys start\`, talk to Varys, then try again.`);
    process.exit(1);
  }
  files = (args.includes("--all") ? names : names.slice(-1)).map((name) => join(dir, name));
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(
  process.execPath,
  [vitest, "run", "test/sim/replay-local.test.ts", "--silent=false"],
  { cwd: root, stdio: "inherit", env: { ...process.env, VARYS_REPLAY: JSON.stringify(files) } },
);
process.exit(result.status ?? 1);
