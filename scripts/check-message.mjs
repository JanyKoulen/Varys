// Keeps commit messages and pull request text to plain change notes: no maintainer's name, no
// links to private chats, no notes about how the work was organised. Crediting Claude is fine:
// a `Co-Authored-By: Claude` line, or the Claude Code footer and its session link. Run by
// lefthook on every commit, and by CI on every pull request's commits, title and description.
//
//   node scripts/check-message.mjs <file>           a commit message, as git's commit-msg hook gives it
//   node scripts/check-message.mjs --range a..b     every commit message in a range
//   node scripts/check-message.mjs --pr             the pull request in $GITHUB_EVENT_PATH

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** What may not be in a message, and why, checked line by line, case aside. */
const rules = [
  [/claude-session:/i, "a Claude session line"],
  [/claude\.ai\/(code|artifact|project|chat)/i, "a claude.ai link"],
  [/claude-projects-attribution|requested by \*\*|\bproject thread\b/i, "an attribution line"],
  [/\bjany\b|koulen/i, "the maintainer's name"],
  [
    /\bcoordinator\b|\bproject chat\b|\b(this|that|another|other|separate|tests) thread\b|\bmac tapes\b|\b(the user's|my) (logs|tapes)\b|\bspec\.md\b/i,
    "a note about how the work was run",
  ],
];

/**
 * The repository's own addresses, on GitHub and on its Pages site, and its package's name on npm
 * name the maintainer's account, GitHub adds a co-author line with the maintainer's private
 * noreply address when it squashes a pull request, and the Claude Code footer links to
 * claude.ai/code or a session there; all are fine.
 */
const allowed =
  /github\.com\/janykoulen\/varys|janykoulen\.github\.io\/varys|janykoulen\/tap|@janykoulen\/varys|^co-authored-by: [^<]*<[^>]*@users\.noreply\.github\.com>\s*$|claude\.ai\/code(\/session_\w+)?(?![\w/?])/gi;

/** Each problem in `text`, as "line 3 has a claude.ai link". Git's comment lines are skipped. */
function problems(text) {
  const found = [];
  // `git commit --verbose` puts the diff below a scissors line; it isn't part of the message.
  const [message = ""] = text.split(/^# -+ >8 -+$/m);
  message.split("\n").forEach((line, index) => {
    if (line.startsWith("#")) return;
    const checked = line.replace(allowed, "");
    for (const [pattern, what] of rules) {
      if (pattern.test(checked)) found.push(`line ${index + 1} has ${what}: ${line.trim()}`);
    }
  });
  return found;
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

/**
 * Dependabot writes its own text, quoting the release notes of what it updates, which may say
 * anything; only what people write is checked.
 */
const bot = "dependabot[bot]";

/**
 * Those who may push here. Anyone else's pull request is squashed into a commit a maintainer
 * writes, which the check on main reads, so only its title, which that commit starts from, is
 * checked: its own commits and description may keep the lines the contributor's tools add.
 */
const maintainers = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Each message to check, with a name for it. */
function messages(args) {
  if (args[0] === "--range") {
    const ids = git(["rev-list", "--no-merges", args[1]]).split("\n").filter(Boolean);
    return ids
      .filter((id) => git(["log", "-1", "--format=%an", id]).trim() !== bot)
      .map((id) => [`commit ${id.slice(0, 7)}`, git(["log", "-1", "--format=%B", id])]);
  }
  if (args[0] === "--pr") {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
    const pr = event.pull_request ?? {};
    if (pr.user?.login === bot) return [];
    const title = ["pull request title", pr.title ?? ""];
    if (!maintainers.has(pr.author_association)) return [title];
    return [title, ["pull request description", pr.body ?? ""]];
  }
  if (args[0] === undefined) throw new Error("give a commit message file, --range or --pr");
  return [["commit message", readFileSync(args[0], "utf8")]];
}

let failed = false;
for (const [name, text] of messages(process.argv.slice(2))) {
  for (const problem of problems(text)) {
    console.error(`${name}: ${problem}`);
    failed = true;
  }
}
if (failed) {
  console.error(
    "Commit messages and pull requests are plain change notes: what was wrong, what changed, what the user notices.",
  );
  process.exit(1);
}
