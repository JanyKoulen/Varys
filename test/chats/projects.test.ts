import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  aboutFromFolder,
  createProjects,
  notAProject,
  parseProjects,
  savedSessions,
  tilde,
  untilde,
} from "../../src/chats/projects.js";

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
    expect(parseProjects(text, "/home/sam")).toEqual([
      {
        name: "website",
        folder: "/home/sam/code/site",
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
    // Claude Code names the folder after the path, with each character but a letter or digit as "-".
    const dir = join(history, folder.replace(/[^A-Za-z0-9]/g, "-"));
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
    expect(text).toContain(`folder: ${join("~", "code", "personal-website")}`);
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

  it("leaves out a project the user removed, and adds it again only to a new list", async () => {
    await ran(join(home, "code", "client-work"), 1000);
    await projects().refresh();
    expect(await readFile(file, "utf8")).toContain("## client-work");
    // The user takes it out, as the list invites; Varys looks again every few minutes.
    await writeFile(file, "# Projects\n");
    await projects().refresh();
    expect(await readFile(file, "utf8")).toBe("# Projects\n");
    // A folder Claude Code is used in for the first time is still added.
    await ran(join(home, "code", "game"), 2000);
    const list = projects();
    await list.refresh();
    expect(list.list().map((project) => project.name)).toEqual(["game"]);
    // Deleting the whole list starts it over.
    await rm(file);
    await projects().refresh();
    expect(await readFile(file, "utf8")).toContain("## client-work");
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

// Windows takes the space off the end of a folder's name.
describe.skipIf(process.platform === "win32")("folders whose name ends in a space", () => {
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

  const ran = async (folder: string) => {
    const dir = join(history, folder.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(dir, { recursive: true });
    await mkdir(folder, { recursive: true });
    await writeFile(join(dir, "s.jsonl"), `${JSON.stringify({ cwd: folder })}\n`);
  };

  it("keeps the space, so the folder is found", async () => {
    const folder = join(home, "Clients and notes ");
    await ran(folder);
    const list = createProjects({ file, exclude: [general], claudeProjects: history, home });
    await list.refresh();
    expect(list.list()).toEqual([{ name: "Clients and notes", folder, words: [] }]);
    expect(await readFile(file, "utf8")).toContain("folder: `~/Clients and notes `");
    // Read again, it is the same folder, and isn't added twice.
    await list.refresh();
    expect(list.list().map((project) => project.folder)).toEqual([folder]);
  });

  it("mends a list written without the space, and its duplicate", async () => {
    const folder = join(home, "Clients and notes ");
    await ran(folder);
    await writeFile(
      file,
      [
        "## Clients and notes",
        "folder: ~/Clients and notes",
        "## Clients and notes-2",
        "folder: ~/Clients and notes",
      ].join("\n"),
    );
    const list = createProjects({ file, exclude: [general], claudeProjects: history, home });
    await list.refresh();
    expect(list.list()).toEqual([{ name: "Clients and notes", folder, words: [] }]);
  });
});

describe("savedSessions", () => {
  it("lists a folder's Claude Code chats, newest first", async () => {
    const projects = await mkdtemp(join(tmpdir(), "varys-claude-"));
    try {
      const dir = join(projects, "-Users-a-Clients-and-notes-");
      await mkdir(dir);
      await writeFile(join(dir, "old.jsonl"), "{}\n");
      await writeFile(join(dir, "new.jsonl"), "{}\n");
      await utimes(join(dir, "old.jsonl"), 1000, 1000);
      await utimes(join(dir, "new.jsonl"), 2000, 2000);
      expect(await savedSessions("/Users/a/Clients and notes ", projects)).toEqual(["new", "old"]);
      expect(await savedSessions("/Users/a/none", projects)).toEqual([]);
    } finally {
      await rm(projects, { recursive: true, force: true });
    }
  });
});

describe("aboutFromFolder", () => {
  it("takes the first line of prose from the README", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-about-"));
    try {
      expect(await aboutFromFolder(folder)).toBeUndefined();
      await writeFile(
        join(folder, "README.md"),
        "# Site\n\n[![build](x.svg)](ci)\n\n```sh\nnpm i\n```\n\nMy **personal** site, built with [Astro](https://astro.build).\n",
      );
      expect(await aboutFromFolder(folder)).toBe("My personal site, built with Astro.");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("Windows folders", () => {
  const home = "C:\\Users\\Ann Lee";
  const general = "C:\\Users\\Ann Lee\\Varys General";

  it("writes and reads a folder in the home folder from ~", () => {
    expect(tilde("C:\\Users\\Ann Lee\\code\\site", home)).toBe("~\\code\\site");
    // A terminal may give the drive in lower case.
    expect(tilde("c:\\Users\\Ann Lee\\code", home)).toBe("~\\code");
    expect(tilde("D:\\work\\site", home)).toBe("D:\\work\\site");
    expect(untilde("~\\code\\site", home)).toBe("C:\\Users\\Ann Lee\\code\\site");
    // Written with forward slashes, it is still the folder Claude Code names with backslashes.
    expect(untilde("~/code/site", home)).toBe("C:\\Users\\Ann Lee\\code\\site");
  });

  it("offers project folders, not hidden, temporary or Varys's own ones", () => {
    const offered = (folder: string) => !notAProject(folder, home, [general]);
    expect(offered("C:\\Users\\Ann Lee\\code\\site")).toBe(true);
    expect(offered("D:\\work\\site")).toBe(true);
    expect(offered(home)).toBe(false);
    expect(offered("c:\\users\\ann lee")).toBe(false);
    expect(offered("C:\\")).toBe(false);
    expect(offered("C:\\Users\\Ann Lee\\.config\\tool")).toBe(false);
    expect(offered("C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\run-1")).toBe(false);
    expect(offered("C:\\Users\\Ann Lee\\Varys General\\notes")).toBe(false);
    // A folder written in projects.md with forward slashes is the same folder.
    expect(offered("C:/Users/Ann Lee/Varys General/notes")).toBe(false);
    expect(offered(untilde("~/AppData/Local/Temp/run-1", home))).toBe(false);
  });
});
