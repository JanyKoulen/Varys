import { describe, expect, it } from "vitest";
import { ago, type Frame, renderView } from "../../src/cli/view/render.js";
import { keyAction } from "../../src/cli/view/terminal.js";
import { cell, colorLevel, painter, tail, width, wrap } from "../../src/cli/view/text.js";
import { viewNow, viewState } from "./view-fixture.js";

const frame: Frame = {
  connection: "connected",
  state: viewState,
  input: "",
  pane: "conversation",
  ownsVarys: false,
};

function render(
  columns: number,
  rows: number,
  changes: Partial<Frame> = {},
  color = painter("none"),
) {
  return renderView(
    { ...frame, ...changes },
    { columns, rows, now: viewNow, paint: color, home: "/Users/alex" },
  );
}

describe("terminal view", () => {
  it("draws the mockup's frame at 80 columns", () => {
    expect(`\n${render(80, 30).join("\n")}\n`).toMatchSnapshot();
  });

  it("draws the mockup's frame at 120 columns", () => {
    expect(`\n${render(120, 30).join("\n")}\n`).toMatchSnapshot();
  });

  it("fills the terminal exactly, without a line too wide, at any size", () => {
    for (const [columns, rows] of [
      [80, 24],
      [120, 40],
      [60, 16],
      [40, 12],
      [200, 60],
    ] as const) {
      const lines = render(columns, rows, { input: "a very long line ".repeat(20) });
      expect(lines).toHaveLength(rows);
      for (const line of lines) expect(width(line)).toBeLessThanOrEqual(columns);
    }
  });

  it("keeps the sessions that need the user when the terminal is short", () => {
    const lines = render(80, 18);
    expect(lines.join("\n")).toContain("needs you");
    expect(lines.join("\n")).not.toContain("ROUTINES");
    // The conversation still has its lines above the input.
    expect(lines.join("\n")).toContain("Sent to the game.");
  });

  it("marks a session that needs approval with a bar, in colour", () => {
    const lines = render(80, 30, {}, painter("256"));
    const row = lines.find((line) => line.includes("backend"));
    expect(row?.startsWith("\x1b[38;5;214m▌")).toBe(true);
    expect(row).toContain("needs you");
  });

  it("uses only the basic colours where the terminal has no more, and none with NO_COLOR", () => {
    const basic = render(80, 30, {}, painter("basic")).join("\n");
    expect(basic).not.toContain("38;5;");
    expect(basic).toContain("\x1b[33m");
    expect(render(80, 30, {}, painter("none")).join("\n")).not.toContain("\x1b");
    expect(colorLevel(8, {})).toBe("256");
    expect(colorLevel(4, {})).toBe("basic");
    expect(colorLevel(24, { NO_COLOR: "1" })).toBe("none");
    expect(colorLevel(1, {})).toBe("none");
  });

  it("shows the log instead of the conversation", () => {
    const text = render(80, 30, { pane: "log" }).join("\n");
    expect(text).toContain("heard Hey Varys on desk");
    expect(text).not.toContain("Sent to the game.");
    expect(text).toContain("tab conversation");
  });

  it("offers to start Varys when it isn't running, with what it said if it stopped", () => {
    const text = render(80, 24, {
      connection: "not running",
      startLog: ["Starting Varys…", "Error: port 8443 is in use"],
    }).join("\n");
    expect(text).toContain("Varys isn't running.");
    expect(text).toContain("enter starts it here");
    expect(text).toContain("port 8443 is in use");
    expect(text).toContain("enter start · esc quit");
  });

  it("says quitting stops Varys when this view started it", () => {
    expect(render(80, 24, { ownsVarys: true }).join("\n")).toContain("esc stop Varys and quit");
  });

  it("shows the end of a long typed line, next to the cursor", () => {
    const line = render(80, 24, { input: `start ${"word ".repeat(30)}end` }).at(-3) ?? "";
    expect(line).toContain("…");
    expect(line).toContain("end█");
  });
});

describe("terminal view text", () => {
  it("counts wide characters and colour codes right", () => {
    expect(width("game")).toBe(4);
    expect(width("\x1b[1mgame\x1b[0m")).toBe(4);
    expect(width("日本")).toBe(4);
    expect(width("🎵 calm")).toBe(7);
    expect(cell("play something calm", 10)).toBe("play some…");
    expect(cell("2m", 4, "right")).toBe("  2m");
    expect(tail("hello world", 6)).toBe("…world");
  });

  it("wraps at spaces and breaks words longer than a line", () => {
    expect(wrap("lowering the jump gravity and trying again", 16)).toEqual([
      "lowering the",
      "jump gravity and",
      "trying again",
    ]);
    expect(wrap("see https://example.com/a/very/long/path", 12)).toEqual([
      "see",
      "https://exam",
      "ple.com/a/ve",
      "ry/long/path",
    ]);
  });

  it("says how long ago, in the fewest characters", () => {
    expect(ago(viewNow, viewNow - 10_000)).toBe("now");
    expect(ago(viewNow, viewNow - 12 * 60_000)).toBe("12m");
    expect(ago(viewNow, viewNow - 3 * 3_600_000)).toBe("3h");
  });
});

describe("terminal view keys", () => {
  it("types, sends on enter and clears with escape", () => {
    expect(keyAction({ name: "g" }, "g", "", "connected")).toEqual({ type: "input", input: "g" });
    expect(keyAction({ name: "return" }, "\r", " tell the game hi ", "connected")).toEqual({
      type: "send",
      text: "tell the game hi",
    });
    expect(keyAction({ name: "return" }, "\r", "  ", "connected")).toEqual({ type: "none" });
    expect(keyAction({ name: "backspace" }, undefined, "hi🎵", "connected")).toEqual({
      type: "input",
      input: "hi",
    });
    expect(keyAction({ name: "w", ctrl: true }, undefined, "tell the game", "connected")).toEqual({
      type: "input",
      input: "tell the ",
    });
    expect(keyAction({ name: "escape" }, undefined, "tell", "connected")).toEqual({
      type: "input",
      input: "",
    });
  });

  it("quits with escape on an empty line or Ctrl+C, and lets q be typed", () => {
    expect(keyAction({ name: "escape" }, undefined, "", "connected")).toEqual({ type: "quit" });
    expect(keyAction({ name: "c", ctrl: true }, undefined, "words", "connected")).toEqual({
      type: "quit",
    });
    expect(keyAction({ name: "q" }, "q", "", "connected")).toEqual({ type: "input", input: "q" });
    expect(keyAction({ name: "q" }, "q", "", "not running")).toEqual({ type: "quit" });
  });

  it("starts Varys from the not-running screen, and toggles the log with tab", () => {
    expect(keyAction({ name: "return" }, "\r", "", "not running")).toEqual({ type: "start" });
    expect(keyAction({ name: "x" }, "x", "", "not running")).toEqual({ type: "none" });
    expect(keyAction({ name: "tab" }, "\t", "", "connected")).toEqual({ type: "toggle" });
  });

  it("turns a pasted line break into a space", () => {
    expect(keyAction({}, "two\nlines", "", "connected")).toEqual({
      type: "input",
      input: "two lines",
    });
  });
});
