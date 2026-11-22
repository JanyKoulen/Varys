import { describe, expect, it } from "vitest";
import { trustStep } from "../../../../src/cli/wizard/steps/trust.js";
import type { TrustState } from "../../../../src/setup/trust.js";
import { scripted } from "../fake-varys.js";

function deps(state: TrustState, platform: NodeJS.Platform = "darwin", ok = true) {
  let trusted = 0;
  return {
    value: {
      platform,
      state: async () => state,
      trust: async () => {
        trusted += 1;
        return {
          ok,
          message: ok
            ? "This Mac trusts Varys's certificate."
            : "The Mac didn't trust it; nothing changed.",
        };
      },
    },
    trusted: () => trusted,
  };
}

describe("setup's question about trusting Varys's certificate", () => {
  it("asks once, plainly, and trusts it on Enter", async () => {
    const { prompter, shown } = scripted([true]);
    const d = deps("not trusted");
    await trustStep(prompter, d.value);
    expect(d.trusted()).toBe(1);
    expect(shown.join("\n")).toContain("until this Mac trusts its certificate");
    expect(shown).toContain("✓ This Mac trusts Varys's certificate.");
  });

  it("changes nothing on Esc, and says how to do it later", async () => {
    const { prompter, shown } = scripted([false]);
    const d = deps("not trusted");
    await trustStep(prompter, d.value);
    expect(d.trusted()).toBe(0);
    expect(shown.join("\n")).toContain("`varys trust`");
  });

  it("says what went wrong when the user turns the Mac's dialog down", async () => {
    const { prompter, shown } = scripted([true]);
    await trustStep(prompter, deps("not trusted", "darwin", false).value);
    expect(shown).toContain("! The Mac didn't trust it; nothing changed.");
  });

  it("asks on Linux too, where Chrome keeps its own certificates", async () => {
    const { prompter } = scripted([true]);
    const d = deps("not trusted", "linux");
    await trustStep(prompter, d.value);
    expect(d.trusted()).toBe(1);
  });

  it("says nothing when the computer trusts it already, or can't be asked", async () => {
    for (const [state, platform] of [
      ["trusted", "darwin"],
      ["unknown", "darwin"],
      ["unknown", "linux"],
      ["not trusted", "freebsd"],
    ] as const) {
      const { prompter, shown } = scripted([]);
      const d = deps(state, platform);
      await trustStep(prompter, d.value);
      expect(shown).toEqual([]);
      expect(d.trusted()).toBe(0);
    }
  });
});
