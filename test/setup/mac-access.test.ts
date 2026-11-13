import { describe, expect, it } from "vitest";
import {
  accessibilityAdvice,
  accessibilityRule,
  accessibilitySettings,
  appRunningVarys,
  hasAccessibility,
} from "../../src/setup/mac-access.js";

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

describe("hasAccessibility", () => {
  it("reads macOS's answer, and asks with its dialog only when told to", async () => {
    const scripts: string[] = [];
    const run = (answer: string) => async (script: string) => {
      scripts.push(script);
      return answer;
    };
    expect(await hasAccessibility({ platform: "darwin", run: run("true") })).toBe(true);
    expect(await hasAccessibility({ platform: "darwin", run: run("false"), ask: true })).toBe(
      false,
    );
    expect(scripts[0]).toContain("AXIsProcessTrusted()");
    expect(scripts[1]).toContain("AXTrustedCheckOptionPrompt: true");
  });
  it("can't tell off a Mac or when the check fails", async () => {
    expect(await hasAccessibility({ platform: "linux", run: async () => "true" })).toBeUndefined();
    const fails = async () => {
      throw new Error("osascript: not found");
    };
    expect(await hasAccessibility({ platform: "darwin", run: fails })).toBeUndefined();
  });
});

describe("accessibilityRule", () => {
  it("tells a Mac run which app to switch on and opens the page", () => {
    const rule = accessibilityRule({ TERM_PROGRAM: "Apple_Terminal" }, "darwin");
    expect(rule).toContain("turn on Terminal in System Settings");
    expect(rule).toContain(accessibilitySettings);
  });
  it("says nothing elsewhere", () => {
    expect(accessibilityRule({}, "linux")).toBe("");
  });
});
