import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loginAdvice } from "../../src/agents/kinds.js";
import { agentsNeedingLogin, recordLogin } from "../../src/app/login-state.js";
import { failureMessage } from "../../src/chats/agent-messages.js";

describe("failure messages", () => {
  it("turns an expired login into an instruction", () => {
    const reply = {
      ok: false,
      spoken: "",
      error: "auth" as const,
      detail: "claude reported success: Failed to authenticate: OAuth session expired",
    };
    expect(failureMessage(reply, "claude-code")).toBe(
      "Claude Code needs you to log in again: run `claude` and type /login",
    );
    expect(failureMessage(reply, "codex")).toBe(
      "Codex needs you to log in again: run `codex login`",
    );
    expect(loginAdvice("hermes")).toBe("hermes needs you to log in again");
  });

  it.each([
    ["rate_limit", "Claude Code has hit its usage limit; try again later"],
    ["timeout", "Claude Code took longer than the routine's timeout and was stopped"],
    [
      "run_limit",
      "too many runs Varys started by itself this hour (agent.maxUnaskedRunsPerHour in config.json)",
    ],
    ["busy", "skipped because newer requests were waiting"],
    ["offline", "Claude Code couldn't reach the internet"],
  ] as const)("explains %s", (error, text) => {
    expect(failureMessage({ ok: false, spoken: "", error }, "claude-code")).toBe(text);
  });

  it("keeps detail for unexpected failures", () => {
    expect(
      failureMessage({ ok: false, spoken: "", error: "crash", detail: "exit 2" }, "codex"),
    ).toBe("Codex failed: exit 2");
  });
});

describe("login state", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-state-"));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("remembers a failed login until a run succeeds, keeping other state", async () => {
    const path = join(folder, "state.json");
    await writeFile(path, JSON.stringify({ other: 1 }));
    expect(await agentsNeedingLogin(path)).toEqual({});

    await recordLogin(path, "claude-code", false, new Date("2026-10-18T08:31:00.000Z"));
    expect(await agentsNeedingLogin(path)).toEqual({ "claude-code": "2026-10-18T08:31:00.000Z" });

    await recordLogin(path, "claude-code", true);
    expect(await agentsNeedingLogin(path)).toEqual({});
    expect(JSON.parse(await readFile(path, "utf8")).other).toBe(1);
  });

  it("treats a missing or broken state file as empty", async () => {
    expect(await agentsNeedingLogin(join(folder, "missing.json"))).toEqual({});
    await writeFile(join(folder, "broken.json"), "{");
    expect(await agentsNeedingLogin(join(folder, "broken.json"))).toEqual({});
  });
});
