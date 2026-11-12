import { describe, expect, it } from "vitest";
import { desktopRefusal, hasClaudeDesktop } from "../../src/cli/desktop-app.js";

describe("hasClaudeDesktop", () => {
  const installed = () => true;
  it("is the Claude app on a Mac, where it is installed", () => {
    expect(hasClaudeDesktop({}, "darwin", installed)).toBe(true);
    expect(hasClaudeDesktop({}, "darwin", () => false)).toBe(false);
    expect(hasClaudeDesktop({}, "linux", installed)).toBe(false);
  });
  it("leaves chats in a terminal when asked to", () => {
    expect(hasClaudeDesktop({ VARYS_OPEN_CHATS: "terminal" }, "darwin", installed)).toBe(false);
  });
});

describe("desktopRefusal", () => {
  it("says plainly when the chat is open elsewhere", () => {
    expect(
      desktopRefusal(
        "^D\b\bSession bef06e99 is open in another terminal. Run /desktop there instead.\r\n",
      ),
    ).toBe("the chat is open elsewhere right now, such as in Varys while it talks");
  });
  it("passes on anything else it said, last line first", () => {
    expect(desktopRefusal("\x1b[2mStarting\x1b[0m\r\nNo conversation found\r\n")).toBe(
      "No conversation found",
    );
    expect(desktopRefusal("")).toBeUndefined();
  });
});
