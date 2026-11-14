import { describe, expect, it } from "vitest";
import { onScreen } from "../../src/chats/on-screen.js";

const sees = (signals: Parameters<typeof onScreen>[0]) => onScreen(signals)?.sees;

describe("onScreen", () => {
  it("sees the answer with the chat's window in front and the user facing the screen", () => {
    expect(onScreen({ inFront: true, camera: "facing", idleMs: 600_000 })).toEqual({
      sees: true,
      why: "its window is in front and you're facing the screen",
    });
  });

  it("doesn't with another window in front, however the user sits", () => {
    expect(sees({ inFront: false, camera: "facing", idleMs: 0 })).toBe(false);
  });

  it("doesn't when the user is turned away, e.g. to their phone, or not there", () => {
    expect(onScreen({ inFront: true, camera: "away", idleMs: 1000 })).toEqual({
      sees: false,
      why: "you aren't facing the screen",
    });
  });

  it("without a camera, goes by the keyboard and mouse", () => {
    expect(sees({ inFront: true, idleMs: 5000 })).toBe(true);
    expect(sees({ inFront: true, idleMs: 5 * 60_000 })).toBe(false);
  });

  it("can't tell with nothing to go by", () => {
    expect(onScreen({})).toBeUndefined();
    expect(onScreen({ inFront: true })).toBeUndefined();
    // A camera says it even where the window can't be told, e.g. a chat in tmux.
    expect(sees({ camera: "facing" })).toBe(true);
  });
});
