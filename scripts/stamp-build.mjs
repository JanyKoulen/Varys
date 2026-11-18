// Writes dist/build.json with the commit this build was made from, so `varys start` can say when
// the checkout has moved on since, as after a `git pull` without `npm run build`. Outside a git
// checkout of its own, such as an install from npm, it leaves no stamp, and Varys says nothing.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";

const stamp = "dist/build.json";
const git = (...args) => {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
};

const top = git("rev-parse", "--show-toplevel");
const commit =
  top !== undefined && realpathSync(top) === realpathSync(".")
    ? git("rev-parse", "HEAD")
    : undefined;
if (commit === undefined || commit === "") await rm(stamp, { force: true });
else await writeFile(stamp, `${JSON.stringify({ commit })}\n`);
