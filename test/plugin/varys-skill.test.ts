import { access, readdir, readFile } from "node:fs/promises";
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

  it("keeps SKILL.md short and links only files one level down that exist", async () => {
    // Anthropic's skill guide: under 500 lines, details in files read only when needed, and
    // links one level deep, as an agent may only skim a file that another file points to.
    const text = await readFile(new URL("SKILL.md", skillFolder), "utf8");
    expect(text.split("\n").length).toBeLessThan(500);
    const links = [...text.matchAll(/\]\(([^)#]+)\)/g)].map((match) => match[1] as string);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      await access(new URL(link, skillFolder));
      const linked = link.endsWith("/") ? "" : await readFile(new URL(link, skillFolder), "utf8");
      // Long references open with what is in them, for an agent that reads only the top.
      if (linked.split("\n").length > 100) expect(linked.slice(0, 400)).toMatch(/Contents/);
    }
  });

  it("gives a shell command for every tool, and says what to ask first only once", async () => {
    const text = await readFile(new URL("SKILL.md", skillFolder), "utf8");
    // `varys screen` does what the screen tool does, for agents without MCP.
    expect(text).not.toContain("MCP only");
    expect(text).toContain("`varys screen press Send`");
    // A meaning, not a list of English words to match: the agent judges any language.
    expect(text).not.toMatch(/"whenever", "each morning"/);
    const seeThenAct = await readFile(new URL("references/see-then-act.md", skillFolder), "utf8");
    // The permission check asks before a payment the user asked for, so don't ask twice; a
    // press on the screen gets past it, so that needs the user's own words.
    expect(seeThenAct).toContain("so don't ask again");
    expect(seeThenAct).toContain("can't tell what a `screen` press does");
    expect(seeThenAct).not.toContain("always ask out loud first");
  });

  it("points agents only to files in the Varys folder that the package ships", async () => {
    const packageJson = await readFile(new URL("../../package.json", import.meta.url), "utf8");
    const shipped = (JSON.parse(packageJson) as { files: string[] }).files;
    const references = await readdir(new URL("references/", skillFolder), { recursive: true });
    const texts = await Promise.all(
      [
        "SKILL.md",
        ...references.filter((file) => file.endsWith(".md")).map((name) => `references/${name}`),
      ].map((file) => readFile(new URL(file, skillFolder), "utf8")),
    );
    const pattern = /(?<![\w/.~-])(?:docs|adapters|native)\/[\w./-]*\w/g;
    const paths = [...new Set(texts.flatMap((text) => text.match(pattern) ?? []))];
    expect(paths).toContain("docs/devices.md");
    for (const path of paths) {
      await access(new URL(`../../${path}`, import.meta.url));
      expect(shipped, path).toContain(path.split("/")[0]);
    }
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
    // Music on walking in says the goal, not a device or a script, with the user's own tools.
    const music = routines.find((routine) => routine.name === "walk-in-music");
    expect(music?.tools).toEqual([{ kind: "user" }]);
    expect(music?.instructions).toContain("a speaker in this place that\ncan play music");
    // A routine the user showed once is a brief with their own tools, not a replay of clicks.
    const invoices = routines.find((routine) => routine.name === "weekly-invoices");
    expect(invoices?.tools).toEqual([{ kind: "user" }]);
    expect(invoices?.instructions).toContain("work on the screen only when nothing else can");
    // Seeing someone arrive, then acting: the frame first, and paying asked out loud.
    const visitor = routines.find((routine) => routine.name === "visitor");
    expect(visitor?.trigger).toEqual({ on: "event", event: "anna_arrived" });
    expect(visitor?.tools).toContainEqual({ kind: "mcp", server: "varys", tools: ["ask"] });
    expect(routines.map((routine) => routine.trigger.on).sort()).toEqual([
      "agent_notification",
      "event",
      "event",
      "person_entered",
      "person_entered",
      "person_left",
      "schedule",
      "schedule",
      "schedule",
      "user_said",
      "user_said",
    ]);
  });
});
