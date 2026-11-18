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
    expect(scripts[2]).toContain("CGPreflightScreenCaptureAccess");
    await askPermission("screen", { platform: "darwin", run: answers("false", scripts) });
    expect(scripts[3]).toContain("CGRequestScreenCaptureAccess");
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
    expect(await checkPermission("files", { ...base, probe: probe("missing") })).toBeUndefined();
    expect(seen[0]).toBe("/Users/me/Library/Application Support/com.apple.TCC/TCC.db");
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
    expect(scripts[0]).toContain("authorizationStatusForMediaType");
    expect(await checkMicrophone({ platform: "linux", run: answers("3") })).toBeUndefined();
  });
});
