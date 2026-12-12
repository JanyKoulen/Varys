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

  it("names Codex as the one asking when its hook says so, and Claude otherwise", async () => {
    const questions: string[] = [];
    const asks = createApprovals({
      agents: { whose: () => undefined },
      shelf: { task: () => {} },
      running,
      home: dir,
      retryFile,
      ask: async (question) => {
        questions.push(question);
        return "yes";
      },
      spokenApprovals: true,
      log: () => {},
      now: () => Date.now(),
    });
    const signal = new AbortController().signal;
    await asks.approve({ ...step, folder: "/work/backend", harness: "codex" }, signal);
    await asks.approve({ ...step, harness: "codex" }, signal);
    await asks.approve(step, signal);
    expect(questions).toEqual([
      "Backend wants to run git push. Allow?",
      "Codex wants to run git push. Allow?",
      "Claude wants to run git push. Allow?",
    ]);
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

  describe("a run the user let send one message when they set its wait", () => {
    const notes: string[] = [];
    beforeEach(() => {
      notes.length = 0;
    });

    function sendingRun(answer = "no") {
      const asked: string[] = [];
      const asks = createApprovals({
        agents: { whose: () => undefined },
        shelf: { task: () => {} },
        running,
        home: dir,
        retryFile,
        ask: async (question) => {
          asked.push(question);
          return answer;
        },
        spokenApprovals: true,
        log: (line) => lines.push(line),
        note: (line) => notes.push(line),
        now: () => Date.now(),
      });
      return { asks, asked };
    }

    const text = {
      toolName: "mcp__messages__send_message",
      toolInput: { to: "Anna", text: "The door is open." },
      sessionId: "s9",
      run: "run-9",
    };
    const signal = new AbortController().signal;
    const forAnna = {
      about: "the wait for anna_arrived",
      to: ["Anna", "Anna Example <anna@example.com>", "+46 70 123 45 67"],
    };

    it("sends that one without asking, then asks about a second", async () => {
      const { asks, asked } = sendingRun();
      asks.allowOneSend("run-9", forAnna);
      await expect(asks.approve(text, signal)).resolves.toEqual({ decision: "allow", answer: "" });
      expect(asked).toEqual([]);
      expect(notes).toEqual([
        "Claude sent without asking again, as the user said when setting the wait for anna_arrived: use messages send message, to Anna",
      ]);
      expect(lines.at(-1)).toBe(notes[0]);
      await expect(asks.approve(text, signal)).resolves.toMatchObject({ decision: "deny" });
      expect(asked).toHaveLength(1);
    });

    it.each([
      ["a payment", "mcp__wallet__pay_invoice", { to: "Anna", total: 20 }],
      ["a send that moves money", "mcp__bank__send_money", { to: "Anna" }],
      ["a send whose input names an amount", "mcp__chat__send", { to: "Anna", amount: 20 }],
      ["a delete", "mcp__mail__delete_email", { id: "m1" }],
      ["a push", "Bash", { command: "git push origin main" }],
      ["a command", "Bash", { command: "rm -rf build" }],
      ["a tool no send rule names", "mcp__mail__draft_email", { to: "Anna" }],
    ])("still asks about %s, and keeps the send for later", async (_case, toolName, toolInput) => {
      const { asks, asked } = sendingRun();
      asks.allowOneSend("run-9", forAnna);
      const result = await asks.approve({ ...text, toolName, toolInput }, signal);
      expect(result.decision).toBe("deny");
      expect(asked).toHaveLength(1);
      await expect(asks.approve(text, signal)).resolves.toMatchObject({ decision: "allow" });
      expect(asked).toHaveLength(1);
    });

    it.each([
      ["someone else", { to: "Mallory", text: "The door is open." }],
      ["someone else too", { to: ["anna@example.com", "mallory@example.com"], text: "Hi" }],
      ["another address with her name", { to: "Anna Example <mallory@example.com>", text: "Hi" }],
      ["a copy to someone else", { to: "anna@example.com", bcc: "mallory@example.com" }],
      ["a reply into a thread", { thread_id: "t1", text: "The door is open." }],
      ["a reply to a thread, addressed", { to: "Anna", reply_to_message_id: "m1" }],
      ["nobody it names", { text: "The door is open." }],
    ])("asks about a send to %s, and keeps the send for her", async (_case, toolInput) => {
      const { asks, asked } = sendingRun();
      asks.allowOneSend("run-9", forAnna);
      await expect(asks.approve({ ...text, toolInput }, signal)).resolves.toMatchObject({
        decision: "deny",
      });
      expect(asked).toHaveLength(1);
      expect(lines).toContainEqual(
        expect.stringContaining("may be sending to someone the user didn't say yes to"),
      );
      await expect(asks.approve(text, signal)).resolves.toMatchObject({ decision: "allow" });
      expect(asked).toHaveLength(1);
    });

    it.each([
      ["her email, in any case", { to: ["ANNA@example.com"], subject: "Door" }],
      ["her number, written another way", { phone_number: "070-123 45 67", text: "Door" }],
      ["her name and address", { recipient: "Anna Example <anna@example.com>" }],
      ["her, from the user's own address", { from: "me@example.com", to: "Anna" }],
    ])("sends to %s without asking", async (_case, toolInput) => {
      const { asks, asked } = sendingRun();
      asks.allowOneSend("run-9", forAnna);
      await expect(asks.approve({ ...text, toolInput }, signal)).resolves.toMatchObject({
        decision: "allow",
      });
      expect(asked).toEqual([]);
    });

    it("asks as before in a run without it, another run, or once the run has ended", async () => {
      const { asks, asked } = sendingRun("yes");
      await asks.approve(text, signal);
      const takeBack = asks.allowOneSend("run-9", forAnna);
      await asks.approve({ ...text, run: "run-10" }, signal);
      const { run: _, ...notARun } = text;
      await asks.approve(notARun, signal);
      takeBack();
      await asks.approve(text, signal);
      expect(asked).toHaveLength(4);
      expect(notes).toEqual([]);
    });

    it("lets a step auto mode stopped only as a message through on its retry", async () => {
      const { asks, asked } = sendingRun();
      asks.allowOneSend("run-9", forAnna);
      const send = {
        toolName: "Bash",
        toolInput: {
          command: `osascript -e 'tell application "Messages" to send "The door is open." to buddy "+46701234567"'`,
        },
        sessionId: "s9",
        run: "run-9",
      };
      const paying = { ...send, stopped: "[Payments]" };
      await expect(asks.approve(paying, signal)).resolves.toMatchObject({ decision: "deny" });
      expect(asked).toHaveLength(1);
      const messaging = { ...send, stopped: "[Messaging People]" };
      await expect(asks.approve(messaging, signal)).resolves.toMatchObject({ decision: "allow" });
      expect(asked).toHaveLength(1);
      await expect(asks.allowed(send)).resolves.toBe(true);
      await asks.close();
    });

    it("asks about a command it can't see goes only to her", async () => {
      const { asks, asked } = sendingRun();
      asks.allowOneSend("run-9", forAnna);
      // A no hushes a stopped session's next try, so each is its own session.
      const tell = (to: string) => ({
        toolName: "Bash",
        toolInput: {
          command: `osascript -e 'tell application "Messages" to send "The door is open." to buddy "${to}"'`,
        },
        sessionId: `s-${to}`,
        run: "run-9",
        stopped: "[Messaging People]",
      });
      await expect(asks.approve(tell("+15550100"), signal)).resolves.toMatchObject({
        decision: "deny",
      });
      await expect(asks.approve(tell("Anna"), signal)).resolves.toMatchObject({
        decision: "deny",
      });
      expect(asked).toHaveLength(2);
      await asks.close();
    });
  });

  it("marks a task Varys started as waiting for approval while it asks", async () => {
    running.set("task-1", { title: "email", folder: undefined, session: () => ({}) });
    const asks = approvals(async () => "yes");
    await asks.approve({ ...step, run: "run-1" }, new AbortController().signal);
    expect(shelved).toEqual(["approval", "working"]);
  });
});
