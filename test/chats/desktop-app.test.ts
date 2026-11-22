import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  desktopRefusal,
  hasClaudeDesktop,
  moveTodayToDesktop,
  newChatLink,
  openElsewhere,
  openedChatNote,
  openLink,
  openNewChat,
} from "../../src/chats/desktop-app.js";
import { createDayBook, type DayBook, type SavedDay } from "../../src/memory/day-session.js";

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

describe("moveTodayToDesktop", () => {
  const today: SavedDay = { day: "2026-11-12", agent: "claude-code", sessionId: "day-1" };
  const book = (saved: SavedDay | undefined) => {
    const saves: SavedDay[] = [];
    const days = createDayBook({ file: join(tmpdir(), "varys-never-written.json") });
    const day: DayBook = {
      dayOf: () => "2026-11-12",
      endOf: days.endOf,
      saved: () => saved,
      save: (each) => saves.push(each),
    };
    return { day, saves };
  };

  it("opens the chat in the app, after Varys lets go, and has Varys carry on in a copy", async () => {
    const { day, saves } = book(today);
    const opened: string[] = [];
    const moved = await moveTodayToDesktop({
      book: day,
      folder: "/Users/a/Varys General",
      at: 0,
      letGo: async () => true,
      open: async (id) => {
        opened.push(id);
      },
    });
    expect(moved).toEqual({ ok: true, name: "Varys, Thursday Nov 12" });
    expect(opened).toEqual(["day-1"]);
    expect(saves).toEqual([{ ...today, handedOver: true }]);
  });

  it("says why it didn't", async () => {
    const open = async () => {
      throw new Error(openElsewhere);
    };
    const parts = { folder: "/f", at: 0, letGo: async () => true, open };
    expect(await moveTodayToDesktop({ ...parts, book: book(undefined).day })).toEqual({
      ok: false,
      reason: "nothing",
    });
    expect(
      await moveTodayToDesktop({ ...parts, book: book(today).day, letGo: async () => false }),
    ).toEqual({ ok: false, reason: "answering" });
    const busy = book(today);
    expect(await moveTodayToDesktop({ ...parts, book: busy.day })).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(busy.saves).toEqual([]);
  });
});

describe("newChatLink", () => {
  it("types the request into a new chat in the Claude app, in the folder", () => {
    expect(newChatLink(" Read the address & send it ", "/Users/jo/Varys General", true)).toBe(
      "claude://code/new?q=Read%20the%20address%20%26%20send%20it&folder=%2FUsers%2Fjo%2FVarys%20General",
    );
  });
  it("types it into Claude Code in a terminal without the app", () => {
    expect(newChatLink("click through it", "/home/jo/Varys General", false)).toBe(
      "claude-cli://open?q=click%20through%20it&cwd=%2Fhome%2Fjo%2FVarys%20General",
    );
  });
  it("keeps a long request within what a link carries", () => {
    const link = newChatLink("a".repeat(9000), "/f", true);
    expect(decodeURIComponent(/q=([^&]*)/.exec(link)?.[1] ?? "")).toHaveLength(4000);
  });
});

describe("openNewChat", () => {
  it("opens the chat in the Claude app where it is installed", async () => {
    const opened: string[] = [];
    const open = async (url: string) => {
      opened.push(url);
    };
    expect(await openNewChat("click through it", "/f", { desktop: true, open })).toEqual({
      ok: true,
      where: "app",
    });
    expect(await openNewChat("click through it", "/f", { desktop: false, open })).toEqual({
      ok: true,
      where: "terminal",
    });
    expect(opened).toEqual([
      "claude://code/new?q=click%20through%20it&folder=%2Ff",
      "claude-cli://open?q=click%20through%20it&cwd=%2Ff",
    ]);
  });
  it("says why when the computer can't open it", async () => {
    const open = async () => {
      throw new Error("No application knows how to open claude://code/new");
    };
    const opened = await openNewChat("click through it", "/f", { desktop: true, open });
    expect(opened).toEqual({
      ok: false,
      detail: "No application knows how to open claude://code/new",
    });
  });
});

describe("openedChatNote", () => {
  it("tells Claude where the chat opened and to send it for the user", () => {
    const app = openedChatNote({ ok: true, where: "app" });
    expect(app).toContain("new chat in the Claude app");
    expect(app).toContain("Send it now, so the user doesn't have to");
    expect(app).toContain("press Return");
    expect(openedChatNote({ ok: true, where: "terminal" })).toContain("terminal window");
  });
  it("says honestly when none opened", () => {
    const note = openedChatNote({ ok: false, detail: "open exited with 1" });
    expect(note).toContain("Couldn't open a new chat (open exited with 1)");
    expect(note).toContain("Varys's own chats can't use");
  });
});

describe.skipIf(process.platform === "win32" || process.platform === "darwin")("openLink", () => {
  const path = process.env.PATH;
  let bin: string | undefined;
  afterEach(async () => {
    process.env.PATH = path;
    if (bin !== undefined) await rm(bin, { recursive: true, force: true });
  });

  /** Puts an `xdg-open` that runs `script` first on the PATH. */
  async function fakeOpener(script: string) {
    bin = await mkdtemp(join(tmpdir(), "varys-open-"));
    const file = join(bin, "xdg-open");
    await writeFile(file, `#!/bin/sh\n${script}\n`);
    await chmod(file, 0o755);
    process.env.PATH = `${bin}:${path ?? ""}`;
  }

  it("resolves once the opener hands the link on", async () => {
    await fakeOpener("exit 0");
    await expect(openLink("claude://x", "linux")).resolves.toBeUndefined();
  });

  it("rejects with the last line the opener said when it fails", async () => {
    await fakeOpener("echo 'looking' >&2; echo 'no app for claude links' >&2; exit 3");
    await expect(openLink("claude://x", "linux")).rejects.toThrow("no app for claude links");
  });

  it("rejects with the exit code when the opener says nothing", async () => {
    await fakeOpener("exit 4");
    await expect(openLink("claude://x", "linux")).rejects.toThrow("xdg-open exited with 4");
  });
});
