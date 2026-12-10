import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CodexHook,
  isWantedHook,
  trustCodexHooks,
  trustedState,
} from "../../src/agents/codex-hooks.js";

const fakeServer = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));

interface Recorded {
  args: string[];
  requests: Array<{ method: string; params: Record<string, unknown> }>;
}

describe("Codex hook trust", () => {
  let scratch: string;
  let record: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "varys-codex-hooks-"));
    record = join(scratch, "record.json");
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  const hooksFile = () => join(scratch, "hooks.json");
  const listed = (hook: Partial<CodexHook> & { key: string; command: string }) => ({
    eventName: "sessionStart",
    matcher: null,
    source: "user",
    sourcePath: hooksFile(),
    ...hook,
  });
  const program = (hooks: unknown[]) => ({
    command: process.execPath,
    commandArgs: [fakeServer],
    env: { ...process.env, FAKE_RECORD: record, FAKE_HOOKS: JSON.stringify(hooks) },
    cwd: scratch,
  });
  const recorded = async () => JSON.parse(await readFile(record, "utf8")) as Recorded;

  it("trusts exactly the hooks Varys installed, the way Codex's own review does", async () => {
    const ours = "node main.js notify --source codex";
    const hooks = [
      listed({ key: `${hooksFile()}:session_start:0:0`, command: "~/bin/mine" }),
      listed({ key: `${hooksFile()}:session_start:1:0`, command: ours }),
      // The same command in a project's hooks isn't one Varys put there.
      listed({
        key: "/repo/.codex/hooks.json:session_start:0:0",
        command: ours,
        source: "project",
      }),
      listed({
        key: `${hooksFile()}:session_end:0:0`,
        command: ours,
        eventName: "sessionEnd",
        trustStatus: "trusted",
      }),
    ];
    const wanted = [
      { event: "SessionStart", command: ours },
      { event: "SessionEnd", command: ours },
    ];
    expect(await trustCodexHooks(program(hooks), hooksFile(), wanted)).toEqual({
      added: 1,
      untrusted: 0,
    });
    const writes = (await recorded()).requests.filter((r) => r.method === "config/batchWrite");
    expect(writes).toEqual([
      {
        method: "config/batchWrite",
        params: {
          edits: [
            {
              keyPath: "hooks.state",
              mergeStrategy: "upsert",
              value: {
                [`${hooksFile()}:session_start:1:0`]: { trusted_hash: `sha256:${ours}` },
              },
            },
          ],
          reloadUserConfig: true,
        },
      },
    ]);
  });

  it("writes nothing when its hooks are trusted already", async () => {
    const ours = "node main.js notify --source codex";
    const hooks = [
      listed({ key: `${hooksFile()}:session_start:0:0`, command: ours, trustStatus: "trusted" }),
    ];
    const wanted = [{ event: "SessionStart", command: ours }];
    expect(await trustCodexHooks(program(hooks), hooksFile(), wanted)).toEqual({
      added: 0,
      untrusted: 0,
    });
    expect((await recorded()).requests.map((r) => r.method)).not.toContain("config/batchWrite");
  });

  it("says how many still need the user's review when Codex doesn't list one", async () => {
    const ours = "node main.js notify --source codex";
    const wanted = [
      { event: "SessionStart", command: ours },
      { event: "Stop", command: ours },
    ];
    const hooks = [listed({ key: `${hooksFile()}:session_start:0:0`, command: ours })];
    expect(await trustCodexHooks(program(hooks), hooksFile(), wanted)).toEqual({
      added: 1,
      untrusted: 1,
    });
  });

  it("says Codex couldn't help when it isn't installed", async () => {
    const result = await trustCodexHooks(
      { command: join(scratch, "no-codex"), env: process.env, cwd: scratch },
      hooksFile(),
      [{ event: "SessionStart", command: "x" }],
    );
    expect(result).toMatchObject({ unavailable: expect.any(String) });
  });

  it("matches a listed hook by event, command and matcher", () => {
    const hook = listed({ key: "k", command: "c", eventName: "preToolUse", matcher: "^Bash$" });
    const parsed = { ...hook, currentHash: "h", trustStatus: "untrusted" } as CodexHook;
    expect(isWantedHook(parsed, [{ event: "PreToolUse", command: "c", matcher: "^Bash$" }])).toBe(
      true,
    );
    expect(isWantedHook(parsed, [{ event: "PreToolUse", command: "c" }])).toBe(false);
    expect(isWantedHook(parsed, [{ event: "PostToolUse", command: "c", matcher: "^Bash$" }])).toBe(
      false,
    );
    expect(trustedState([parsed])).toEqual({ k: { trusted_hash: "h" } });
  });
});
