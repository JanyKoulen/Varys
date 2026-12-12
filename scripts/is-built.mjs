// Exits 0 when dist/ was built from this checkout's commit and nothing it is built from has
// changed since; 1 otherwise. npm 10 runs a clone's `prepare` script on every `npx varys` there,
// and rebuilding each time would replace the code under a Varys that is running, so `prepare`
// builds only when this says the build is out of date.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** What the build reads: a change to any of them needs a new build. */
const inputs = [
  "src",
  "scripts",
  "package.json",
  "package-lock.json",
  "tsconfig.base.json",
  "tsconfig.build.json",
];

function git(...args) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function stampedCommit() {
  try {
    return JSON.parse(readFileSync("dist/build.json", "utf8")).commit;
  } catch {
    return undefined;
  }
}

const commit = stampedCommit();
const built =
  typeof commit === "string" &&
  commit === git("rev-parse", "HEAD") &&
  git("status", "--porcelain", "--", ...inputs) === "";
process.exit(built ? 0 : 1);
