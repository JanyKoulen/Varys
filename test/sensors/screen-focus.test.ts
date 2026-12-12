import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { createScreen } from "../../src/sensors/screen.js";
import {
  clipboardHidden,
  focusScript,
  hiddenClipboardTypes,
  linuxFocus,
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

  it("hides keys and passwords in what was selected or copied, and in titles", () => {
    // Put together, so the repository's secret scan doesn't take these for real ones.
    const key = ["gh", "p_", "A1b2C3d4E5".repeat(4)].join("");
    const selection = `Use ${key} here.`;
    const focus = parseFocus(
      printed({
        app: "Terminal",
        window: `curl -u user:${"s3cret"}Pass example.com`,
        document: `https://example.com/cb?access_token=${"abc123"}def456`,
        selection,
        selectionLength: selection.length,
        clipboard: "Tr0ub4dor&3",
        clipboardTypes: ["public.utf8-plain-text"],
      }),
    );
    expect(focus).toMatchObject({
      window: "curl -u user:[secret hidden] example.com",
      document: "https://example.com/cb?access_token=[secret hidden]",
      selection: "Use [secret hidden] here.",
      selectionLength: "Use [secret hidden] here.".length,
      clipboard: "[secret hidden]",
      clipboardLength: "[secret hidden]".length,
    });
    const linux = linuxFocus({ primary: selection, clipboard: "DB_PASSWORD=hunter22" });
    expect(linux.selection).toBe("Use [secret hidden] here.");
    expect(linux.clipboard).toBe("DB_PASSWORD=[secret hidden]");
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

  it("reads X's selected text and clipboard, never a password manager's copy", () => {
    const focus = linuxFocus({
      app: "Firefox",
      window: "Menu",
      primary: "Soup of the day",
      targets: "TARGETS\nUTF8_STRING\ntext/plain",
      clipboard: "https://example.com/menu",
    });
    expect(focus).toMatchObject({
      app: "Firefox",
      window: "Menu",
      selection: "Soup of the day",
      selectionLength: 15,
      clipboard: "https://example.com/menu",
      clipboardLength: 24,
    });
    const hidden = linuxFocus({
      targets: "TARGETS\nx-kde-passwordManagerHint\ntext/plain",
      clipboard: "hunter2",
    });
    expect(hidden.clipboard).toBeUndefined();
    // A new copy reads as a change, the same text again doesn't.
    expect(linuxFocus({ clipboard: "a" }).clipboardChanges).not.toBe(
      linuxFocus({ clipboard: "b" }).clipboardChanges,
    );
    expect(linuxFocus({ clipboard: "a" }).clipboardChanges).toBe(
      linuxFocus({ clipboard: "a" }).clipboardChanges,
    );
  });

  it("asks X's tools on Linux, and nothing on Wayland", async () => {
    const calls: string[] = [];
    const answers: Record<string, string> = {
      "xprop -root _NET_ACTIVE_WINDOW": "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007",
      "xprop -id 0x3a00007 WM_CLASS _NET_WM_NAME WM_NAME":
        'WM_CLASS(STRING) = "evince", "Evince"\n_NET_WM_NAME(UTF8_STRING) = "letter.pdf"',
      "xclip -o -selection primary": "Dear Alex,",
      "xclip -o -selection clipboard -t TARGETS": "TARGETS\nx-kde-passwordManagerHint",
    };
    const run = async (command: string, args: readonly string[]) => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      const answer = answers[line];
      if (answer === undefined) throw new Error("no such thing");
      return answer;
    };
    const x = createScreen(run, "linux", { env: { DISPLAY: ":0" } });
    expect(await x.focus()).toMatchObject({
      app: "Evince",
      window: "letter.pdf",
      selection: "Dear Alex,",
    });
    // The clipboard is a password manager's: its text is never asked for.
    expect(calls).not.toContain("xclip -o -selection clipboard");

    calls.length = 0;
    const wayland = createScreen(run, "linux", {
      env: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
    });
    expect(await wayland.focus()).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
