import { describe, expect, it } from "vitest";
import {
  clipboardHidden,
  frontWindow,
  linuxDisplay,
  parseActiveWindow,
  parseWindowClass,
  parseWindowName,
} from "../../src/sensors/x11.js";

describe("x11", () => {
  it("tells a Wayland desktop from X11, though both set DISPLAY", () => {
    expect(linuxDisplay({ DISPLAY: ":0" })).toBe("x11");
    expect(linuxDisplay({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" })).toBe("wayland");
    expect(linuxDisplay({ WAYLAND_DISPLAY: "wayland-0" })).toBe("wayland");
    expect(linuxDisplay({ DISPLAY: "", WAYLAND_DISPLAY: "" })).toBeUndefined();
    expect(linuxDisplay({})).toBeUndefined();
  });

  it("reads the window in front from xprop", () => {
    expect(parseActiveWindow("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007")).toBe(
      "0x3a00007",
    );
    expect(parseActiveWindow("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0")).toBeUndefined();
    expect(parseWindowClass('WM_CLASS(STRING) = "gnome-terminal-server", "Gnome-terminal"')).toBe(
      "Gnome-terminal",
    );
    const printed = [
      'WM_CLASS(STRING) = "navigator", "Firefox"',
      '_NET_WM_NAME(UTF8_STRING) = "Menü \\"today\\" — Firefox"',
      'WM_NAME(STRING) = "Menu"',
    ].join("\n");
    expect(parseWindowClass(printed)).toBe("Firefox");
    expect(parseWindowName(printed)).toBe('Menü "today" — Firefox');
    expect(parseWindowName('WM_NAME(STRING) = "Terminal"')).toBe("Terminal");
    expect(parseWindowName("WM_NAME:  not found.")).toBeUndefined();
  });

  it("names the app and title in front, and nothing when xprop can't tell", async () => {
    const answers: Record<string, string> = {
      "xprop -root _NET_ACTIVE_WINDOW": "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007",
      "xprop -id 0x3a00007 WM_CLASS _NET_WM_NAME WM_NAME":
        'WM_CLASS(STRING) = "evince", "Evince"\n_NET_WM_NAME(UTF8_STRING) = "letter.pdf"',
    };
    const run = async (command: string, args: readonly string[]) =>
      answers[[command, ...args].join(" ")];
    expect(await frontWindow(run)).toEqual({ app: "Evince", title: "letter.pdf" });
    expect(await frontWindow(async () => undefined)).toBeUndefined();
  });

  it("knows a password manager's copy by its type", () => {
    expect(clipboardHidden("TARGETS\nx-kde-passwordManagerHint\ntext/plain")).toBe(true);
    expect(clipboardHidden("TARGETS\nUTF8_STRING")).toBe(false);
    expect(clipboardHidden(undefined)).toBe(false);
  });
});
