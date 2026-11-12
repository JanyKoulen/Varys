import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  desktopRefusal,
  hasClaudeDesktop,
  moveTodayToDesktop,
  openElsewhere,
} from "../../src/chats/desktop-app.js";
import { createDayBook, type DayBook, type SavedDay } from "../../src/routines/day-session.js";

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
