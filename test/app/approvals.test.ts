import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApprovals, type RunningTask } from "../../src/app/approvals.js";

describe("approvals", () => {
  let dir: string;
  let retryFile: string;
  const lines: string[] = [];
  const running = new Map<string, RunningTask>();
  const shelved: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-approvals-"));
    retryFile = join(dir, "retry-allowed");
    lines.length = 0;
    shelved.length = 0;
    running.clear();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function approvals(
    answer: (signal: AbortSignal | undefined) => Promise<string>,
    spokenApprovals = true,
  ) {
    return createApprovals({
      agents: { whose: () => undefined },
      shelf: { task: (_id, _title, state) => shelved.push(state) },
      running,
      home: dir,
      retryFile,
      ask: (_question, options) => answer(options.signal),
      spokenApprovals,
      log: (line) => lines.push(line),
      now: () => Date.now(),
    });
  }

  const step = { toolName: "Bash", toolInput: { command: "git push" }, sessionId: "s1" };

  it("lets a stopped step through once after a yes, and leaves no retry file behind", async () => {
    const asks = approvals(async () => "yes");
    const result = await asks.approve(
      { ...step, stopped: "pushes code" },
      new AbortController().signal,
    );
    expect(result.decision).toBe("allow");
    await expect(asks.allowed(step)).resolves.toBe(true);
    await expect(asks.allowed(step)).resolves.toBe(false);
    await asks.close();
    await expect(stat(retryFile)).rejects.toThrow();
  });

  it("asks for an answer in the user's own voice, read out word for word", async () => {
    let asked: { exact?: boolean; yours?: boolean } = {};
    const asks = createApprovals({
      agents: { whose: () => undefined },
      shelf: { task: () => {} },
      running,
      home: dir,
      retryFile,
      ask: async (_question, options) => {
        asked = options;
        return "yes";
      },
      spokenApprovals: true,
      log: () => {},
      now: () => Date.now(),
    });
    await asks.approve(step, new AbortController().signal);
    expect(asked).toMatchObject({ exact: true, yours: true });
    await asks.close();
  });

  it("leaves the question on screen without asking when spoken approvals are off", async () => {
    let asked = 0;
    const asks = approvals(async () => {
      asked += 1;
      return "yes";
    }, false);
    const result = await asks.approve(step, new AbortController().signal);
    expect(result.decision).toBe("unclear");
    expect(asked).toBe(0);
    expect(lines.at(-1)).toContain("spoken approvals are off");
  });

  it("doesn't ask about a session's stopped steps again after a no, until the user talks to it", async () => {
    let asked = 0;
    const asks = approvals(async () => {
      asked += 1;
      return "no";
    });
    const signal = new AbortController().signal;
    await asks.approve({ ...step, stopped: "pushes code" }, signal);
    const again = await asks.approve({ ...step, stopped: "pushes code" }, signal);
    expect(again.decision).toBe("unclear");
    expect(asked).toBe(1);
    asks.heardFrom("s1");
    await asks.approve({ ...step, stopped: "pushes code" }, signal);
    expect(asked).toBe(2);
  });

  it("stops asking once the session moves on, as when the user answered on screen", async () => {
    const asks = approvals(
      (signal) =>
        new Promise((resolve) =>
          signal?.addEventListener("abort", () => resolve(""), { once: true }),
        ),
    );
    const pending = asks.approve(step, new AbortController().signal);
    asks.sessionEvent("s1", "Notification");
    asks.sessionEvent("s1", "Stop");
    await expect(pending).resolves.toEqual({ decision: "unclear", answer: "" });
    expect(lines.at(-1)).toContain("answered on screen");
  });

  it("marks a task Varys started as waiting for approval while it asks", async () => {
    running.set("task-1", { title: "email", folder: undefined, session: () => ({}) });
    const asks = approvals(async () => "yes");
    await asks.approve({ ...step, run: true }, new AbortController().signal);
    expect(shelved).toEqual(["approval", "working"]);
  });
});
