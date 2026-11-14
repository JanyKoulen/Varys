import { describe, expect, it } from "vitest";
import { claudeCodeArgs } from "../../src/agents/claude-code.js";
import { codexPrompt } from "../../src/agents/codex.js";
import {
  createSpokenFieldReader,
  finalReply,
  replyInstructions,
  replyInstructionsIn,
} from "../../src/agents/reply.js";

describe("finalReply", () => {
  it("reads the structured reply, or else takes the message as it stands", () => {
    expect(finalReply('{"ok":false,"spoken":"  Nothing   new. "}')).toEqual({
      ok: false,
      spoken: "Nothing new.",
    });
    expect(finalReply("Done.\n")).toEqual({ ok: true, spoken: "Done." });
    expect(finalReply("  ")).toEqual({ ok: false, spoken: "" });
  });
});

/** Feeds the JSON in pieces of `size` characters and joins what the reader gives back. */
function readInPieces(json: string, size: number): string[] {
  const read = createSpokenFieldReader();
  const out: string[] = [];
  for (let at = 0; at < json.length; at += size) out.push(read(json.slice(at, at + size)));
  return out;
}

describe("createSpokenFieldReader", () => {
  it("gives the spoken text as it is written, whatever the pieces", () => {
    const spoken = 'She said "yes" \\ then left.\nNext line, 50% off — café ✓ 😀';
    const json = JSON.stringify({ ok: true, spoken });
    for (const size of [1, 2, 3, 7, json.length]) {
      expect(readInPieces(json, size).join("")).toBe(spoken);
    }
  });

  it("decodes \\u escapes, also when cut in half", () => {
    const json = '{"ok":true,"spoken":"caf\\u00e9 \\ud83d\\ude00"}';
    for (const size of [1, 4, 9]) {
      expect(readInPieces(json, size).join("")).toBe("café 😀");
    }
  });

  it("works when spoken comes first, and ignores what follows it", () => {
    const pieces = readInPieces('{"spoken": "Done.", "ok": true}', 4);
    expect(pieces.join("")).toBe("Done.");
  });

  it("gives nothing until the spoken field starts", () => {
    const read = createSpokenFieldReader();
    expect(read('{"ok":fal')).toBe("");
    expect(read('se,"spok')).toBe("");
    expect(read('en":"Hi')).toBe("Hi");
  });
});

describe("replyInstructionsIn", () => {
  it("asks for the spoken answer in the user's language, and adds nothing for English", () => {
    expect(replyInstructionsIn()).toBe(replyInstructions);
    expect(replyInstructionsIn("Swedish")).toBe(
      `${replyInstructions} The user speaks Swedish with Varys, so write \`spoken\` in Swedish.`,
    );
  });

  it("reaches Claude Code's system prompt and Codex's prompt", () => {
    const request = {
      runId: "r1",
      prompt: "What's on today?",
      tools: [{ kind: "read" as const }],
      persist: false,
      timeoutMs: 1000,
    };
    const built = claudeCodeArgs(request, { cwd: "/work", language: "German" });
    expect(built.ok && built.args[built.args.indexOf("--append-system-prompt") + 1]).toBe(
      replyInstructionsIn("German"),
    );
    expect(codexPrompt(request, "German")).toBe(
      `What's on today?\n\n${replyInstructionsIn("German")}`,
    );
    expect(codexPrompt(request)).toBe(`What's on today?\n\n${replyInstructions}`);
  });
});
