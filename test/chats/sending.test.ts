import { describe, expect, it } from "vitest";
import { compactToolInput } from "../../src/chats/approve.js";
import { isPlainSend, stoppedAsMessage } from "../../src/chats/sending.js";

describe("a plain send", () => {
  it("is a tool the send rules name, with nothing in it about money", () => {
    for (const toolName of [
      "mcp__claude_ai_Gmail__send_message",
      "mcp__slack__reply_to_thread",
      "mcp__mail__forward",
      "mcp__social__post_update",
    ]) {
      expect(isPlainSend({ toolName, toolInput: { to: "Anna", body: "Hi" } }), toolName).toBe(true);
    }
  });

  it("isn't anything that might pay, order, delete or push as well", () => {
    for (const toolName of [
      "mcp__venmo__send_payment",
      "mcp__bank__send_money",
      "mcp__shop__post_order",
      "mcp__mail__send_and_delete",
      "mcp__app__send_push",
      "mcp__mail__delete_email",
      "mcp__mail__draft",
      "Bash",
    ]) {
      expect(isPlainSend({ toolName, toolInput: { to: "Anna" } }), toolName).toBe(false);
    }
    expect(isPlainSend({ toolName: "mcp__chat__send", toolInput: { to: "Anna", amount: 5 } })).toBe(
      false,
    );
    expect(
      isPlainSend({
        toolName: "mcp__chat__send",
        toolInput: { to: "Anna", extra: { currency: "EUR" } },
      }),
    ).toBe(false);
  });

  it("isn't one whose fields were left out on the way to Varys", () => {
    const toolInput = compactToolInput(
      Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`f${index}`, "x".repeat(60)])),
    );
    expect(Object.keys(toolInput)).toContain("…");
    expect(isPlainSend({ toolName: "mcp__chat__send", toolInput })).toBe(false);
  });

  describe("that auto mode stopped", () => {
    const osascript = {
      toolName: "Bash",
      toolInput: {
        command: `osascript -e 'tell application "Messages" to send "Door's open" to buddy "Anna"'`,
        description: "Text Anna",
      },
    };

    it("is one it named only as a message to someone", () => {
      expect(stoppedAsMessage("[Messaging People]")).toBe(true);
      expect(stoppedAsMessage("Messaging People: sends a text to Anna")).toBe(true);
      expect(stoppedAsMessage("[Payments]")).toBe(false);
      expect(stoppedAsMessage("[Messaging People] [Payments]")).toBe(false);
      expect(stoppedAsMessage("[Real-World Transactions]")).toBe(false);
      expect(stoppedAsMessage("[Messaging People] sends money to Anna")).toBe(false);
      expect(stoppedAsMessage("[Data Exfiltration]")).toBe(false);
      expect(isPlainSend({ ...osascript, stopped: "[Messaging People]" })).toBe(true);
      expect(isPlainSend({ ...osascript, stopped: "[Real-World Transactions]" })).toBe(false);
    });

    it("isn't a command that also runs something hard to undo, or that Varys can't see whole", () => {
      const stopped = "[Messaging People]";
      const also = `${osascript.toolInput.command} && rm -rf ~/notes`;
      expect(isPlainSend({ ...osascript, stopped, toolInput: { command: also } })).toBe(false);
      expect(isPlainSend({ ...osascript, stopped, programs: ["curl"] })).toBe(false);
      const long = compactToolInput({
        command: `${osascript.toolInput.command} ${"#".repeat(400)}`,
      });
      expect(isPlainSend({ ...osascript, stopped, toolInput: long })).toBe(false);
    });

    it("isn't one whose step speaks of money anywhere", () => {
      const toolInput = { command: `osascript send.scpt "Pay Anna back"` };
      expect(isPlainSend({ toolName: "Bash", toolInput, stopped: "[Messaging People]" })).toBe(
        false,
      );
    });

    it("is a send tool it stopped as a message, but not a step Varys can't read, like a click", () => {
      const stopped = "[Messaging People]";
      const toolInput = { to: "Anna", body: "Door's open" };
      expect(isPlainSend({ toolName: "mcp__chat__send_message", toolInput, stopped })).toBe(true);
      const click = { action: "left_click", coordinate: [10, 20] };
      expect(isPlainSend({ toolName: "mcp__browser__computer", toolInput: click, stopped })).toBe(
        false,
      );
      expect(isPlainSend({ toolName: "WebFetch", toolInput: { url: "x" }, stopped })).toBe(false);
    });
  });
});
