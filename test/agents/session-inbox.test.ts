import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  inboxAnswers,
  inboxLine,
  inboxMessage,
  sendToInbox,
} from "../../src/agents/session-inbox.js";
import { headline } from "../../src/chats/switchboard.js";

/** A stand-in for a Claude Code session's inbox: collects each line it is sent. */
function fakeInbox(path: string): Promise<{ server: Server; lines: string[] }> {
  const lines: string[] = [];
  const server = createServer((connection) => {
    let buffer = "";
    connection.on("data", (data) => {
      buffer += data.toString();
    });
    connection.on("end", () => {
      lines.push(...buffer.split("\n").filter(Boolean));
      connection.end();
    });
  });
  return new Promise((resolve) => server.listen(path, () => resolve({ server, lines })));
}

describe("session inbox", () => {
  let folder: string;
  let server: Server | undefined;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-inbox-"));
  });

  afterEach(async () => {
    server?.close();
    server = undefined;
    await rm(folder, { recursive: true, force: true });
  });

  it("writes one user message line, the format Claude Code takes on its inbox", async () => {
    const socket = join(folder, "1.sock");
    const inbox = await fakeInbox(socket);
    server = inbox.server;
    expect(await sendToInbox(socket, "hello")).toEqual({ sent: true });
    await expect.poll(() => inbox.lines).toHaveLength(1);
    expect(JSON.parse(inbox.lines[0] ?? "")).toEqual({
      type: "user",
      message: { role: "user", content: "hello" },
    });
  });

  it("keeps a message on one line, whatever it holds", () => {
    const line = inboxLine('two\nlines and "quotes"');
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
  });

  it("checks that an inbox answers without sending it anything", async () => {
    const socket = join(folder, "2.sock");
    const inbox = await fakeInbox(socket);
    server = inbox.server;
    expect(await inboxAnswers(socket)).toBe(true);
    expect(await inboxAnswers(join(folder, "none.sock"))).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inbox.lines).toEqual([]);
  });

  it("says the session is gone when nothing listens", async () => {
    expect(await sendToInbox(join(folder, "none.sock"), "hello")).toEqual({
      sent: false,
      reason: "gone",
    });
  });

  it("gives up on an inbox that never closes the connection", async () => {
    const socket = join(folder, "2.sock");
    server = createServer(() => {});
    await new Promise<void>((resolve) => server?.listen(socket, resolve));
    expect(await sendToInbox(socket, "hello", { timeoutMs: 100 })).toMatchObject({
      sent: false,
      reason: "failed",
    });
  });

  it("quotes the user's words and asks for a short spoken answer", () => {
    const message = inboxMessage("the jump feels floaty.");
    expect(message).toContain('"the jump feels floaty."');
    expect(message).toContain("out loud");
    expect(inboxMessage("is it fixed?", true)).toContain("The user asked this");
    // "I approve" goes through the permission check, not this message.
    expect(message).toContain("try that step again");
  });

  it("asks for the answer first, which is the part Varys says", () => {
    const message = inboxMessage("is the build green?");
    // Varys says a reply's first sentence and a question it ends on, not its last lines.
    expect(message).toContain("Start your last message with the answer");
    expect(message).not.toContain("end with a short spoken answer");
    // A reply written that way is heard as the answer, and its detail stays in the chat.
    const reply =
      "Yes, the build is green. All 2,494 tests pass on main after the last merge, and the two flaky ones held up.\n\n- lint: clean\n- typecheck: clean";
    expect(headline(reply)).toBe("Yes, the build is green.");
  });
});
