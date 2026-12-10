import { describe, expect, it } from "vitest";
import { claudeCodeArgs } from "../../src/agents/claude-args.js";
import { codexPrompt } from "../../src/agents/codex-args.js";
import {
  classifyFailure,
  createSpokenFieldReader,
  errorText,
  finalReply,
  replyInstructions,
  replyInstructionsIn,
  replyJsonSchema,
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

  it("asks for what failed and why even when ok is false, so a refused step is heard", () => {
    expect(replyInstructions).toContain("`spoken` is said even when `ok` is false");
    expect(replyInstructions).toContain("failed or was refused");
    expect(replyJsonSchema.properties.spoken.description).toContain("even when ok is false");
    expect(replyJsonSchema.properties.spoken.description).toContain("couldn't be done and why");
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

describe("classifyFailure", () => {
  it("reads a logged-out agent's error as auth", () => {
    for (const text of [
      "Error: not logged in",
      "Not logged in · Please run /login",
      "Invalid API key · Please run /login",
      "Login required",
      "Please log in to continue",
      "Your session expired; sign in again",
      "unexpected status 401 Unauthorized",
      "Authentication failed",
      'API Error: {"type":"error","error":{"type":"authentication_error"}}',
      "OAuth token has expired. Please obtain a new token.",
    ]) {
      expect(classifyFailure(text), text).toBe("auth");
    }
  });

  it("doesn't take login words inside other words, or in the work, as auth", () => {
    for (const text of [
      "Wrote the changelog info",
      "Closed the dialog index",
      "fixing the login form failed",
      "Added authentication to the API, but the tests fail",
    ]) {
      expect(classifyFailure(text), text).toBe("crash");
    }
  });

  it("reads limits as rate_limit", () => {
    expect(classifyFailure("Claude AI usage limit reached")).toBe("rate_limit");
    expect(classifyFailure("429 Too Many Requests")).toBe("rate_limit");
    expect(classifyFailure("Rate limit exceeded")).toBe("rate_limit");
  });

  it("reads a model the service turns down as model, which no retry fixes", () => {
    for (const text of [
      "The model `gpt-6-luna` does not exist or you do not have access to it.",
      '{"error":{"code":"model_not_found","message":"Not found"}}',
      "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.",
    ]) {
      expect(classifyFailure(text), text).toBe("model");
    }
    expect(classifyFailure("Changed the model so the old field does not exist")).toBe("crash");
  });

  it("reads a network that is down as offline, so asking again isn't the advice", () => {
    for (const text of [
      "API Error: Connection error.",
      "Connection error.",
      "TypeError: fetch failed",
      "getaddrinfo ENOTFOUND api.anthropic.com",
      "getaddrinfo EAI_AGAIN api.anthropic.com",
      "read ECONNRESET",
      "connect ETIMEDOUT 160.79.104.10:443",
      "stream error: error sending request for url (https://api.openai.com/v1/responses)",
    ]) {
      expect(classifyFailure(text), text).toBe("offline");
    }
    // Some other connection, e.g. the work's own database: not the agent's network.
    expect(classifyFailure("the tests failed with a database connection error")).toBe("crash");
  });
});

describe("errorText", () => {
  it("takes the end of stderr, or of stdout when stderr is empty", () => {
    expect(errorText("warming up\nError: not logged in\n", "the login form")).toBe(
      "warming up\nError: not logged in",
    );
    expect(errorText("", "1\n2\n3\n4\n5\n6\nError: login required")).toBe(
      "3\n4\n5\n6\nError: login required",
    );
  });
});
