import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadRoutines } from "../../src/routines/load.js";

const skillFolder = new URL("../../plugin/skills/varys/", import.meta.url);

describe("varys skill", () => {
  it("has Agent Skills frontmatter that both Claude Code and Codex accept", async () => {
    const text = await readFile(new URL("SKILL.md", skillFolder), "utf8");
    const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
    expect(match).not.toBeNull();
    const frontmatter = parseYaml(match?.[1] ?? "") as Record<string, unknown>;

    // Only fields from the Agent Skills spec, so neither agent ignores or rejects the skill.
    const specFields = [
      "name",
      "description",
      "license",
      "compatibility",
      "metadata",
      "allowed-tools",
    ];
    expect(Object.keys(frontmatter).every((key) => specFields.includes(key))).toBe(true);
    expect(frontmatter.name).toBe("varys");
    expect(typeof frontmatter.description).toBe("string");
    expect((frontmatter.description as string).length).toBeLessThanOrEqual(1024);
  });

  it("ships example routines that are all valid", async () => {
    const { routines, problems } = await loadRoutines(
      fileURLToPath(new URL("references/examples/", skillFolder)),
    );
    expect(problems).toEqual([]);
    const walkIn = routines.find((routine) => routine.name === "walk-in");
    expect(walkIn?.greeting).toBe("Welcome back");
    expect(walkIn?.tools).toContainEqual({ kind: "mcp", server: "varys", tools: ["say"] });
    expect(walkIn?.tools).toContainEqual({ kind: "mcp", server: "google-calendar" });
    expect(walkIn?.instructions).toContain("isn't clearly the user");
    expect(routines.map((routine) => routine.trigger.on).sort()).toEqual([
      "agent_notification",
      "event",
      "person_entered",
      "person_left",
      "schedule",
      "schedule",
      "user_said",
      "user_said",
    ]);
  });
});
