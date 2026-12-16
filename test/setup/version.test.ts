import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shellQuote } from "../../src/agents/process.js";
import {
  behindWarning,
  type CheckoutVersion,
  checkoutVersion,
  staleBuildWarning,
  versionWords,
} from "../../src/setup/version.js";

const env = {
  PATH: process.env.PATH ?? "",
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

async function commit(cwd: string, name: string) {
  await writeFile(join(cwd, name), name);
  git(cwd, "add", name);
  git(cwd, "commit", "--quiet", "-m", name);
}

// Each test runs a dozen or more git commands, and on Windows each one takes a moment to start.
describe("which Varys a checkout runs", { timeout: 30_000 }, () => {
  let dir: string;
  let upstream: string;
  let copy: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-version-"));
    upstream = join(dir, "upstream");
    copy = join(dir, "copy");
    await mkdir(upstream);
    git(upstream, "init", "--quiet", "--initial-branch=main");
    await commit(upstream, "one");
    git(dir, "clone", "--quiet", upstream, copy);
  });

  afterEach(async () => {
    // Windows may still hold a file git just used for a moment.
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("says the commit and that it is the newest after fetching", async () => {
    const version = await checkoutVersion({ env, fetch: true }, copy);
    expect(version).toMatchObject({ behind: 0, fetched: true, detached: false, root: copy });
    expect(version?.commit).toBe(git(copy, "rev-parse", "--short", "HEAD"));
    expect(version?.date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(versionWords(version as CheckoutVersion)).toMatch(/, the newest$/);
    expect(behindWarning(version)).toBeUndefined();
  });

  it("counts the changes it lacks once fetched, and tells how to update a detached copy", async () => {
    await commit(upstream, "two");
    await commit(upstream, "three");
    git(copy, "checkout", "--quiet", "--detach");
    expect(await checkoutVersion({ env, fetch: false }, copy)).toMatchObject({ behind: 0 });
    const version = await checkoutVersion({ env, fetch: true }, copy);
    expect(version).toMatchObject({ behind: 2, fetched: true, detached: true });
    expect(behindWarning(version)).toBe(
      `YOU ARE 2 CHANGES BEHIND the newest Varys. Update, then start again: cd ${shellQuote(copy)} && git fetch origin && git checkout -f --detach origin/main && npm ci && npm run build`,
    );
  });

  it("still knows the commit when the fetch fails, without claiming it is the newest", async () => {
    git(copy, "remote", "set-url", "origin", join(dir, "gone"));
    const version = await checkoutVersion({ env, fetch: true }, copy);
    expect(version).toMatchObject({ behind: 0, fetched: false });
    expect(versionWords(version as CheckoutVersion)).not.toMatch(/newest/);
  });

  it("says loudly when the running build is older than the code, as after a pull without a build", async () => {
    const stamp = join(dir, "build.json");
    const old = git(copy, "rev-parse", "HEAD");
    await writeFile(stamp, `${JSON.stringify({ commit: old })}\n`);
    // Built now: nothing to say.
    const fresh = await checkoutVersion({ env, fetch: true, buildStamp: stamp }, copy);
    expect(fresh?.builtFrom).toBeUndefined();
    expect(staleBuildWarning(fresh)).toBeUndefined();

    // The code moved on (here a commit of its own), the build didn't.
    await commit(copy, "two");
    const stale = await checkoutVersion({ env, fetch: true, buildStamp: stamp }, copy);
    expect(stale).toMatchObject({ behind: 0, builtFrom: old.slice(0, stale?.commit.length) });
    expect(versionWords(stale as CheckoutVersion)).toContain(`, built from ${old.slice(0, 7)}`);
    expect(staleBuildWarning(stale)).toBe(
      `THIS COPY STILL RUNS ${stale?.builtFrom}, AN OLDER BUILD than its code at ${stale?.commit}. Build it, then start again: cd ${shellQuote(copy)} && npm run build`,
    );

    // Behind as well: the update, which builds too, is what is said.
    await commit(upstream, "three");
    const behind = await checkoutVersion({ env, fetch: true, buildStamp: stamp }, copy);
    expect(behind?.behind).toBe(1);
    expect(staleBuildWarning(behind)).toBeUndefined();
  });

  it("says nothing of the build without a stamp, or with one it can't read", async () => {
    await commit(copy, "two");
    for (const content of [undefined, "not json", '{"commit":"../../etc"}']) {
      const stamp = join(dir, "stamp.json");
      await rm(stamp, { force: true });
      if (content !== undefined) await writeFile(stamp, content);
      const version = await checkoutVersion({ env, fetch: false, buildStamp: stamp }, copy);
      expect(version?.builtFrom).toBeUndefined();
    }
  });

  it("says nothing outside a checkout of its own", async () => {
    const inside = join(copy, "node_modules", "varys");
    await mkdir(inside, { recursive: true });
    expect(await checkoutVersion({ env, fetch: false }, inside)).toBeUndefined();
    expect(await checkoutVersion({ env, fetch: false }, dir)).toBeUndefined();
  });
});
