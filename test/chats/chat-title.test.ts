import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readChatTitle, titleIn } from "../../src/chats/chat-title.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

describe("titleIn", () => {
  it("takes the name a chat was given over the one Claude Code made up, the last one of each", () => {
    const lines = [
      line({ type: "user", message: { role: "user", content: "touch the file x" } }),
      line({ type: "ai-title", aiTitle: "Plan a garden", sessionId: "s" }),
      line({ type: "ai-title", aiTitle: "Garden plan x", sessionId: "s" }),
    ];
    expect(titleIn(lines.join("\n"))).toBe("Garden plan x");
    lines.push(line({ type: "custom-title", customTitle: " Garden  plans ", sessionId: "s" }));
    lines.push(line({ type: "ai-title", aiTitle: "Something later", sessionId: "s" }));
    expect(titleIn(lines.join("\n"))).toBe("Garden plans");
  });
  it("has none before the chat gets one, and skips a line cut in half", () => {
    expect(titleIn(line({ type: "user", message: "hi" }))).toBeUndefined();
    expect(titleIn('le":"Garden plans"}\n{"type":"custom-title","customTi')).toBeUndefined();
    expect(titleIn(line({ type: "custom-title", customTitle: "  " }))).toBeUndefined();
  });
});

describe("readChatTitle", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-title-"));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("reads the title from the start and the end of a long transcript", async () => {
    const file = join(folder, "s.jsonl");
    const filler = line({ type: "assistant", text: "x".repeat(1000) });
    await writeFile(
      file,
      [
        line({ type: "ai-title", aiTitle: "Early title" }),
        ...Array.from({ length: 300 }, () => filler),
        line({ type: "custom-title", customTitle: "Garden plans" }),
        "",
      ].join("\n"),
    );
    expect(await readChatTitle(file)).toBe("Garden plans");
  });
  it("gives nothing for a missing file or one that isn't a transcript", async () => {
    expect(await readChatTitle(join(folder, "gone.jsonl"))).toBeUndefined();
    const other = join(folder, "notes.txt");
    await writeFile(other, line({ type: "custom-title", customTitle: "Garden plans" }));
    expect(await readChatTitle(other)).toBeUndefined();
    expect(await readChatTitle("s.jsonl")).toBeUndefined();
  });
});
