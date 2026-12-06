import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { createScreen } from "../../src/sensors/screen.js";
import {
  clipboardHidden,
  focusScript,
  hiddenClipboardTypes,
  maxText,
  parseFocus,
} from "../../src/sensors/screen-focus.js";

const printed = (out: Record<string, unknown>) => JSON.stringify(out);

describe("screen focus", () => {
  it("reads the app, window, page, selection and clipboard", () => {
    expect(
      parseFocus(
        printed({
          app: "Safari",
          window: "Quarterly report\n  – Docs",
          document: "https://example.com/report",
          selection: "Sales rose 4%.",
          selectionLength: 14,
          clipboard: "https://example.com/menu",
          clipboardLength: 24,
          clipboardChanges: 41,
          clipboardTypes: ["public.utf8-plain-text"],
        }),
      ),
    ).toEqual({
      app: "Safari",
      window: "Quarterly report – Docs",
      document: "https://example.com/report",
      selection: "Sales rose 4%.",
      selectionLength: 14,
      clipboard: "https://example.com/menu",
      clipboardLength: 24,
      clipboardChanges: 41,
    });
  });

  it("never passes on what a password manager copied", () => {
    for (const type of hiddenClipboardTypes) {
      const focus = parseFocus(
        printed({
          app: "Notes",
          clipboard: "hunter2",
          clipboardTypes: ["public.utf8-plain-text", type],
        }),
      );
      expect(focus?.clipboard).toBeUndefined();
      expect(focus?.clipboardLength).toBeUndefined();
    }
    expect(clipboardHidden(["public.utf8-plain-text"])).toBe(false);
    expect(clipboardHidden(["org.nspasteboard.ConcealedType"])).toBe(true);
  });

  it("cuts long text and keeps its full length", () => {
    const long = "a".repeat(maxText + 500);
    const focus = parseFocus(printed({ selection: long, selectionLength: maxText + 500 }));
    expect(focus?.selection).toHaveLength(maxText);
    expect(focus?.selectionLength).toBe(maxText + 500);
  });

  it("leaves out empty parts and keeps the rest when one is odd", () => {
    expect(
      parseFocus(printed({ app: "Mail", window: "  ", selection: "\n", clipboardChanges: -3 })),
    ).toEqual({
      app: "Mail",
    });
  });

  it("says which macOS switch is off", () => {
    expect(parseFocus(printed({ app: "Finder", refused: "Accessibility" }))?.refused).toBe(
      "Accessibility",
    );
    expect(parseFocus(printed({ app: "Finder", refused: "Screen" }))?.refused).toBeUndefined();
  });

  it("can't tell from output that isn't the script's", () => {
    expect(parseFocus("")).toBeUndefined();
    expect(parseFocus("execution error: nope")).toBeUndefined();
    expect(parseFocus("[1, 2]")).toBeUndefined();
  });

  it("is a script JavaScript can parse", () => {
    expect(() => new Script(focusScript)).not.toThrow();
    expect(focusScript).toContain("AXSecureTextField");
  });

  it("asks osascript on a Mac and nothing elsewhere", async () => {
    const calls: string[][] = [];
    const mac = createScreen(async (command, args) => {
      calls.push([command, ...args]);
      return printed({ app: "Preview", window: "letter.pdf" });
    }, "darwin");
    expect(await mac.focus()).toEqual({ app: "Preview", window: "letter.pdf" });
    expect(calls[0]?.slice(0, 3)).toEqual(["osascript", "-l", "JavaScript"]);
    expect(calls[0]?.at(-1)).toBe(JSON.stringify(hiddenClipboardTypes));

    const failing = createScreen(async () => {
      throw new Error("not allowed");
    }, "darwin");
    expect(await failing.focus()).toBeUndefined();

    const linux = createScreen(async () => {
      throw new Error("never asked");
    }, "linux");
    expect(await linux.focus()).toBeUndefined();
  });
});
