import { describe, expect, it } from "vitest";
import {
  accessibilityAdvice,
  accessibilityRule,
  accessibilitySettings,
  appRunningVarys,
  askPermission,
  checkMicrophone,
  checkPermission,
  hasAccessibility,
  macPermissions,
} from "../../src/agents/mac-access.js";

describe("appRunningVarys", () => {
  it("names the terminal app as System Settings lists it", () => {
    expect(appRunningVarys({ TERM_PROGRAM: "Apple_Terminal" })).toBe("Terminal");
    expect(appRunningVarys({ TERM_PROGRAM: "iTerm.app" })).toBe("iTerm");
    expect(appRunningVarys({ TERM_PROGRAM: "SomeNewTerm" })).toBe("SomeNewTerm");
    expect(appRunningVarys({})).toBeUndefined();
  });
  it("tells apart apps TERM_PROGRAM names alike by their bundle id", () => {
    const vscode = (bundle: string) => ({ TERM_PROGRAM: "vscode", __CFBundleIdentifier: bundle });
    expect(appRunningVarys(vscode("com.todesktop.230313mzl4w4u92"))).toBe("Cursor");
    expect(appRunningVarys(vscode("com.microsoft.VSCode"))).toBe("Visual Studio Code");
    expect(appRunningVarys(vscode("com.example.new"))).toBe("Visual Studio Code");
    const tmux = (bundle: string) => ({ TERM_PROGRAM: "tmux", __CFBundleIdentifier: bundle });
    expect(appRunningVarys(tmux("com.mitchellh.ghostty"))).toBe("Ghostty");
    expect(appRunningVarys(tmux("com.example.new"))).toBeUndefined();
    // A known terminal says itself which it is; a shell no terminal opened names no app.
    const terminal = {
      TERM_PROGRAM: "Apple_Terminal",
      __CFBundleIdentifier: "com.microsoft.VSCode",
    };
    expect(appRunningVarys(terminal)).toBe("Terminal");
    expect(
      appRunningVarys({ __CFBundleIdentifier: "com.anthropic.claudefordesktop" }),
    ).toBeUndefined();
  });
});

describe("accessibilityAdvice", () => {
  it("says which switch to turn on", () => {
    expect(accessibilityAdvice("Terminal")).toBe(
      "turn on Terminal in System Settings > Privacy & Security > Accessibility",
    );
    expect(accessibilityAdvice(undefined)).toContain("the app you start Varys from");
  });
});

const answers =
  (answer: string, scripts: string[] = []) =>
  async (script: string) => {
    scripts.push(script);
    return answer;
  };

describe("checkPermission and askPermission", () => {
  it("reads macOS's answer, and asks with its dialog only when asking", async () => {
    const scripts: string[] = [];
    expect(await hasAccessibility({ platform: "darwin", run: answers("true", scripts) })).toBe(
      true,
    );
    expect(
      await hasAccessibility({ platform: "darwin", run: answers("false", scripts), ask: true }),
    ).toBe(false);
    expect(scripts[0]).toContain("AXIsProcessTrusted()");
    expect(scripts[1]).toContain("AXTrustedCheckOptionPrompt: true");
    expect(
      await checkPermission("screen", { platform: "darwin", run: answers("false", scripts) }),
    ).toBe(false);
    // Bound by hand: osascript's bridge doesn't know these calls on newer versions of macOS.
    expect(scripts[2]).toContain("ObjC.bindFunction('CGPreflightScreenCaptureAccess'");
    await askPermission("screen", { platform: "darwin", run: answers("false", scripts) });
    expect(scripts[3]).toContain("ObjC.bindFunction('CGRequestScreenCaptureAccess'");
  });
  it("tells Full Disk Access by whether macOS's own permission list can be read", async () => {
    const seen: string[] = [];
    const probe = (result: "read" | "denied" | "missing") => async (path: string) => {
      seen.push(path);
      return result;
    };
    const base = { platform: "darwin" as const, home: "/Users/me" };
    expect(await checkPermission("files", { ...base, probe: probe("read") })).toBe(true);
    expect(await checkPermission("files", { ...base, probe: probe("denied") })).toBe(false);
    expect(seen).toEqual([
      "/Library/Application Support/com.apple.TCC/TCC.db",
      "/Library/Application Support/com.apple.TCC/TCC.db",
    ]);
  });
  it("tries the next file Full Disk Access guards when one isn't there", async () => {
    // Newer versions of macOS have no permissions list in the user's own Library.
    const seen: string[] = [];
    const files: Record<string, "read" | "denied" | "missing"> = {
      "/Users/me/Library/Safari/Bookmarks.plist": "denied",
    };
    const probe = async (path: string) => {
      seen.push(path);
      return files[path] ?? "missing";
    };
    const base = { platform: "darwin" as const, home: "/Users/me" };
    expect(await checkPermission("files", { ...base, probe })).toBe(false);
    expect(seen).toEqual([
      "/Library/Application Support/com.apple.TCC/TCC.db",
      "/Users/me/Library/Application Support/com.apple.TCC/TCC.db",
      "/Users/me/Library/Safari/Bookmarks.plist",
    ]);
    const nothing = async () => "missing" as const;
    expect(await checkPermission("files", { ...base, probe: nothing })).toBeUndefined();
  });
  it("checks Automation only by asking, and hears a no", async () => {
    const run = answers("5");
    expect(await checkPermission("automation", { platform: "darwin", run })).toBeUndefined();
    expect(await askPermission("automation", { platform: "darwin", run })).toBe(true);
    const refused = async () => {
      throw new Error(
        "execution error: Not authorized to send Apple events to System Events. (-1743)",
      );
    };
    expect(await askPermission("automation", { platform: "darwin", run: refused })).toBe(false);
  });
  it("can't tell off a Mac or when the check fails", async () => {
    expect(await hasAccessibility({ platform: "linux", run: answers("true") })).toBeUndefined();
    const fails = async () => {
      throw new Error("osascript: not found");
    };
    expect(await hasAccessibility({ platform: "darwin", run: fails })).toBeUndefined();
  });
});

describe("accessibilityRule", () => {
  it("tells a Mac run which app to switch on, for each refusal, with its page", () => {
    const rule = accessibilityRule({ TERM_PROGRAM: "Apple_Terminal" }, "darwin");
    expect(rule).toContain("a switch for Terminal");
    expect(rule).toContain(accessibilitySettings);
    for (const permission of macPermissions) expect(rule).toContain(permission.settings);
    expect(rule).toContain("varys permissions");
  });
  it("says nothing elsewhere", () => {
    expect(accessibilityRule({}, "linux")).toBe("");
  });
});

describe("checkMicrophone", () => {
  it("reads macOS's answer for the app Varys runs in, without asking", async () => {
    const scripts: string[] = [];
    const mac = { platform: "darwin" as const };
    expect(await checkMicrophone({ ...mac, run: answers("3", scripts) })).toBe("allowed");
    expect(await checkMicrophone({ ...mac, run: answers("2") })).toBe("denied");
    expect(await checkMicrophone({ ...mac, run: answers("0") })).toBe("unasked");
    expect(await checkMicrophone({ ...mac, run: answers("") })).toBeUndefined();
    expect(scripts[0]).toContain("NSClassFromString('AVCaptureDevice')");
    expect(await checkMicrophone({ platform: "linux", run: answers("3") })).toBeUndefined();
  });
});
