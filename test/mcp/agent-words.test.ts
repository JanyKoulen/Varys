import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { varysNote } from "../../src/cli/commands/notify.js";
import { sessionInstructions } from "../../src/mcp/server.js";
import { tools } from "../../src/mcp/tools.js";

// What agents are told about Varys's tools, wherever they read it. Varys is there to help them
// serve the user, so the words invite them to use it when it helps, and keep only the limits that
// protect the user (short spoken lines, no step-by-step chatter). Words like "only when the user
// asks" read to an agent as "leave Varys alone", and it then never looked, checked or spoke.

const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";

async function skill(): Promise<string> {
  return readFile(new URL("../../plugin/skills/varys/SKILL.md", import.meta.url), "utf8");
}

describe("the words agents read about Varys", () => {
  it("invite every session to use the tools whenever they help the user", async () => {
    const texts = {
      sessionInstructions,
      varysNote: varysNote(true),
      skill: await skill(),
    };
    for (const [where, text] of Object.entries(texts)) {
      expect(text, where).toMatch(/whenever (they|it) helps?/);
      expect(text, where).not.toMatch(/use them only|only when the user would want/i);
      expect(text, where).not.toMatch(/Use them\s+when the user asks/);
    }
  });

  it("name look in the note a new session gets, beside now, say, ask and when", () => {
    for (const name of ["now", "look", "say", "ask", "when"]) {
      expect(varysNote(false)).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it("don't tell an agent both to give progress as an update and never to narrate it", () => {
    const say = description("say");
    expect(say).not.toContain("Don't narrate progress");
    expect(say).toContain("update");
    expect(say).not.toContain("for when they may be away from the screen");
  });
});
