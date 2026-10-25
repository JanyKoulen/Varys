import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProjects, parseProjects } from "../../src/cli/projects.js";

describe("parseProjects", () => {
  it("reads a section per project, with ~ for the home folder", () => {
    const text = [
      "# Projects",
      "",
      "## website",
      "folder: ~/code/site",
      "words: personal site, portfolio",
      "about: My personal website.",
      "",
      "## no folder",
      "words: nothing",
    ].join("\n");
    expect(parseProjects(text, "/home/example")).toEqual([
      {
        name: "website",
        folder: "/home/example/code/site",
        words: ["personal site", "portfolio"],
        about: "My personal website.",
      },
    ]);
  });
});

describe("createProjects", () => {
  let home: string;
  let history: string;
  let file: string;
  let general: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-projects-"));
    history = join(home, ".claude", "projects");
    general = join(home, "Varys General");
    file = join(general, "projects.md");
    await mkdir(general, { recursive: true });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /** A Claude Code history folder whose transcript ran in `folder`. */
  const ran = async (folder: string, at: number) => {
    const dir = join(history, folder.replaceAll("/", "-"));
    await mkdir(dir, { recursive: true });
    await mkdir(folder, { recursive: true });
    const transcript = join(dir, "s.jsonl");
    await writeFile(transcript, `${JSON.stringify({ type: "user", cwd: folder })}\n`);
    await utimes(transcript, at, at);
  };

  const projects = () =>
    createProjects({ file, exclude: [general], claudeProjects: history, home });

  it("finds project folders in Claude Code's history, newest first", async () => {
    await ran(join(home, "code", "personal-website"), 1000);
    await ran(join(home, "code", "Varys"), 2000);
    await ran(general, 3000);
    await ran(home, 3000);
    const list = projects();
    await list.refresh();
    expect(list.list().map((project) => project.name)).toEqual(["Varys", "personal-website"]);
    expect(list.list()[1]?.words).toEqual(["personal website"]);
    const text = await readFile(file, "utf8");
    expect(text).toContain("# Projects");
    expect(text).toContain("folder: ~/code/personal-website");
  });

  it("never changes what the user wrote, and learns new folders", async () => {
    await writeFile(file, "# Mine\n\n## site\nfolder: ~/code/personal-website\nwords: portfolio\n");
    await ran(join(home, "code", "personal-website"), 1000);
    const list = projects();
    await list.refresh();
    expect(await readFile(file, "utf8")).toBe(
      "# Mine\n\n## site\nfolder: ~/code/personal-website\nwords: portfolio\n",
    );
    await mkdir(join(home, "code", "game"), { recursive: true });
    await list.learn(join(home, "code", "game"));
    await list.learn(join(home, ".hidden"));
    expect(list.list().map((project) => project.name)).toEqual(["site", "game"]);
    expect(await readFile(file, "utf8")).toContain("# Mine\n\n## site\n");
  });

  it("names a project by its name or words, but not by common words", async () => {
    await writeFile(
      file,
      [
        "## site",
        "folder: ~/code/site",
        "words: portfolio, web",
        "## Varys",
        "folder: ~/code/Varys",
      ].join("\n"),
    );
    const list = projects();
    await list.refresh();
    const named = (words: string) => list.named(words).map((project) => project.name);
    expect(named("check the PR on my portfolio")).toEqual(["site"]);
    expect(named("search the web for storms")).toEqual([]);
    expect(named("Varys, what's the weather")).toEqual([]);
    expect(named("fix the build in the Varys repo")).toEqual(["Varys"]);
  });
});
