import { describe, expect, it } from "vitest";
import { claudeCodeKind } from "../../src/agents/claude-code.js";
import { codexKind } from "../../src/agents/codex.js";
import { startBanner } from "../../src/app/start-banner.js";
import { liveVoiceLine } from "../../src/app/voice.js";

const parts = {
  senses: {
    hears: [
      '"Hey Varys" opens a conversation: the live voice listens, Claude answers',
      "clear speech gets attention without the wake word",
      "only your voice gets attention",
      "sounds: doorbell, knock, smoke alarm and more",
    ],
    sees: ["person detection on", "knows your face on camera"],
    speaks: ["marin voice"],
    answers: ["Claude Code ready"],
  },
  consoleUrl: "http://localhost:8443/console/",
  phoneUrls: ["https://192.168.1.20:8443/sensor/"],
  folder: "/Users/alex/Varys General",
  projects: 2,
  trace: "/Users/alex/.varys/logs/varys-2026-11-13.log",
  talks: true,
  problems: 0,
};

describe("what varys start prints once running", () => {
  it("lists what Varys hears, sees and says one per line, and ends with what to do", () => {
    expect(startBanner(parts).join("\n")).toBe(
      [
        "Varys is running.",
        '  Hears:    "Hey Varys" opens a conversation: the live voice listens, Claude answers',
        "            clear speech gets attention without the wake word",
        "            only your voice gets attention",
        "            sounds: doorbell, knock, smoke alarm and more",
        "  Sees:     person detection on",
        "            knows your face on camera",
        "  Speaks:   marin voice",
        "  Answers:  Claude Code ready",
        "  Console:  http://localhost:8443/console/  (open it on this computer)",
        "  Phones:   https://192.168.1.20:8443/sensor/  (pair a phone from the console)",
        "  Folder:   /Users/alex/Varys General  (routines, profile, general sessions)",
        "  Projects: 2, listed in projects.md there; requests about one run in its folder",
        "  Trace:    /Users/alex/.varys/logs/varys-2026-11-13.log  (`varys trace` prints the last conversation)",
        "",
        "Say “Hey Varys” to talk to it. To watch what it does, run `varys` in another terminal.",
        "Ctrl+C stops Varys.",
      ].join("\n"),
    );
  });

  it("says which commit runs, right under the first line", () => {
    const lines = startBanner({ ...parts, version: "c4bb5ad from 2026-11-16 21:40, the newest" });
    expect(lines.slice(0, 2)).toEqual([
      "Varys is running.",
      "  Version:  c4bb5ad from 2026-11-16 21:40, the newest",
    ]);
  });

  it("says what is off, counts the problems above, and doesn't offer talking when it can't", () => {
    const lines = startBanner({
      ...parts,
      senses: { hears: [], sees: [], speaks: [], answers: ["Claude Code ready"] },
      mac: "Varys's chats can't read or press anything in your apps",
      talks: false,
      problems: 3,
    });
    expect(lines).toContain("  Hears:    off");
    expect(lines).toContain("  Speaks:   off");
    expect(lines).toContain("  Mac:      Varys's chats can't read or press anything in your apps");
    expect(lines.at(-3)).toBe("3 things are off: see the ! lines above, or run `varys doctor`.");
    expect(lines.join("\n")).not.toContain("Hey Varys");
    expect(startBanner({ ...parts, problems: 1 })).toContain(
      "One thing is off: see the ! lines above, or run `varys doctor`.",
    );
  });

  it("names the agent that answers in a conversation, whichever it is", () => {
    expect(liveVoiceLine(codexKind)).toBe(
      '"Hey Varys" opens a conversation: the live voice listens, Codex answers',
    );
    expect(liveVoiceLine(claudeCodeKind)).toBe(parts.senses.hears[0]);
    expect(liveVoiceLine(undefined)).toBe(
      '"Hey Varys" opens a conversation: the live voice listens, your open session answers',
    );
  });
});
