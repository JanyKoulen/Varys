import { describe, expect, it } from "vitest";
import { summarizeToolInput } from "../../src/agents/tool-summary.js";

describe("tool input summary", () => {
  it("names what a call does in one short line", () => {
    expect(summarizeToolInput({ command: "ls -la\n  ~/Desktop", description: "list" })).toBe(
      "ls -la ~/Desktop",
    );
    expect(summarizeToolInput({ file_path: "/a/b.md", limit: 20 })).toBe("/a/b.md");
    expect(summarizeToolInput({ to: "sam@example.com", subject: "Hi" })).toBe("sam@example.com");
    expect(summarizeToolInput({ limit: 5 })).toBe('{"limit":5}');
    expect(summarizeToolInput({})).toBeUndefined();
    expect(summarizeToolInput(undefined)).toBeUndefined();
    expect(summarizeToolInput({ command: "x".repeat(300) })).toHaveLength(160);
  });
});
