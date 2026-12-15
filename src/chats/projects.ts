import { open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writePrivateFile } from "../core/files.js";

// The user's projects: the folders they work on with Claude Code and the words they use for them,
// so "add a test in the website" goes to the right folder. They are kept in projects.md in the
// general folder, which the user may edit; folders found in Claude Code's history are added below
// what is there, and a folder the user took out stays out.

/** A folder the user works on with Claude Code, and the words they use for it. */
export interface Project {
  name: string;
  folder: string;
  /** Words that mean this project when said, e.g. "website" or "portfolio". */
  words: string[];
  /** One line on what it is, for Claude choosing where a request belongs. */
  about?: string;
}

export interface ProjectsOptions {
  /** projects.md, in the general folder. */
  file: string;
  /** Folders that are never projects: the general folder and Varys's own. */
  exclude: string[];
  /** Claude Code's history: one folder per project, named after its path. */
  claudeProjects?: string;
  home?: string;
  /** The folders Varys has listed before, so one the user removed isn't added again. */
  offeredFile?: string;
}

export interface Projects {
  list(): Project[];
  /** Reads projects.md again and adds folders found in Claude Code's history. */
  refresh(): Promise<void>;
  /** Adds a folder a session was seen in, if it is new. */
  learn(folder: string): Promise<void>;
  /** The projects the words name, by name or one of their words. */
  named(words: string): Project[];
}

const header = `# Projects

Varys keeps this list from the folders you use Claude Code in. When you name a project, or ask
about one, Varys runs the request in its folder, so the session is listed with that project.
Edit it freely: add \`words:\` you call a project by, a line \`about:\` it, or remove a project
you never want Varys to work in. Varys only adds folders it hasn't listed before; it never
changes what you wrote.
`;

/** Words too common to mean a project on their own. */
const common = new Set(
  "a an and app apps code it my the this that to on in of for project projects test tests src main web home work docs notes new old tmp play music".split(
    " ",
  ),
);

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * A path as it is compared: a Windows one ("C:\…") in any case and with either slash, as Windows
 * reads it, so "~/code/site" in projects.md is the folder Claude Code names C:\…\code\site.
 */
const comparable = (path: string) =>
  /^[A-Za-z]:/.test(path) ? path.toLowerCase().replaceAll("/", "\\") : path;

/** Whether two paths name the same folder. */
const same = (a: string, b: string) => comparable(a) === comparable(b);

/** Whether `folder` is inside `parent`, with either slash: Windows paths have backslashes. */
function inside(folder: string, parent: string): boolean {
  const [path, start] = [comparable(folder), comparable(parent)];
  return path.startsWith(`${start}/`) || path.startsWith(`${start}\\`);
}

/** A folder as projects.md shows it: from "~" when it is in the home folder. */
export function tilde(folder: string, home: string): string {
  return same(folder, home) || inside(folder, home) ? `~${folder.slice(home.length)}` : folder;
}

/**
 * A folder from projects.md as it is on the computer: on Windows with backslashes, as Claude Code
 * and the hooks name it, whichever slash the user wrote.
 */
export function untilde(folder: string, home: string): string {
  // Not join or resolve: they would drop a space at the end of the name.
  const path =
    folder === "~" || inside(folder, "~")
      ? `${home}${folder.slice(1)}`
      : isAbsolute(folder)
        ? folder
        : resolve(folder);
  return /^[A-Za-z]:/.test(path) ? path.replaceAll("/", "\\") : path;
}

/**
 * Whether a folder from Claude Code's history isn't a project to offer: the home folder, the
 * root, Varys's own folders, a hidden folder (".config", or Windows' "AppData" in the home
 * folder) and the temporary folders.
 */
export function notAProject(folder: string, home: string, exclude: readonly string[]): boolean {
  const inHome = inside(folder, home);
  const parts = (inHome ? folder.slice(home.length) : folder).split(/[\\/]/);
  return (
    same(folder, home) ||
    folder === "/" ||
    /^[A-Za-z]:[\\/]?$/.test(folder) ||
    exclude.some((other) => same(folder, other) || inside(folder, other)) ||
    parts.some((part) => part.startsWith(".") && part.length > 1) ||
    (inHome && parts[1]?.toLowerCase() === "appdata") ||
    (!inHome && /^\/(tmp|private|var)\b/.test(folder))
  );
}

/** The same folder, whatever spaces its name ends with and, on Windows, its case and slashes. */
const sameFolder = (a: string, b: string) => same(a.trimEnd(), b.trimEnd());

/** The projects in projects.md: a "## name" section each, with folder, words and about lines. */
export function parseProjects(text: string, home = homedir()): Project[] {
  const projects: Project[] = [];
  let current: Project | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    // A folder in backticks is taken as is, so a name that ends in a space keeps it.
    const exact = /^(?:[-*]\s*)?folder:\s*`([^`]+)`\s*$/i.exec(line)?.[1];
    const title = /^##\s+(.+)$/.exec(line);
    if (title !== null) {
      current = { name: (title[1] ?? "").trim(), folder: "", words: [] };
      projects.push(current);
      continue;
    }
    if (current === undefined) continue;
    const field = /^(?:[-*]\s*)?(folder|words|about):\s*(.*)$/i.exec(line);
    if (field === null) continue;
    const value = (field[2] ?? "").trim();
    switch (field[1]?.toLowerCase()) {
      case "folder":
        current.folder = untilde(exact ?? value, home);
        break;
      case "words":
        current.words = value
          .split(",")
          .map((word) => word.trim())
          .filter((word) => word !== "");
        break;
      case "about":
        if (value !== "") current.about = value;
        break;
    }
  }
  return projects.filter((project) => project.name !== "" && project.folder !== "");
}

function section(project: Project, home: string): string {
  return [
    `## ${project.name}`,
    // Backticks keep a space at either end of the folder's name.
    `folder: ${project.folder === project.folder.trim() ? tilde(project.folder, home) : `\`${tilde(project.folder, home)}\``}`,
    `words: ${project.words.join(", ")}`,
    ...(project.about === undefined ? [] : [`about: ${project.about}`]),
  ].join("\n");
}

/** The folder a Claude Code history folder belongs to, from the cwd its transcripts record. */
async function historyFolder(dir: string): Promise<{ folder: string; at: number } | undefined> {
  let newest: { file: string; at: number } | undefined;
  try {
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const at = (await stat(join(dir, name))).mtimeMs;
      if (newest === undefined || at > newest.at) newest = { file: join(dir, name), at };
    }
  } catch {
    return undefined;
  }
  if (newest === undefined) return undefined;
  const handle = await open(newest.file, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
    if (cwd === undefined) return undefined;
    return { folder: JSON.parse(`"${cwd}"`) as string, at: newest.at };
  } finally {
    await handle.close();
  }
}

/**
 * The Claude Code sessions saved for a folder, newest first, by id. Claude Code keeps them in a
 * folder named after the path, every character but letters and digits made "-".
 */
export async function savedSessions(
  folder: string,
  claudeProjects = join(homedir(), ".claude", "projects"),
): Promise<string[]> {
  const dir = join(claudeProjects, folder.replace(/[^A-Za-z0-9]/g, "-"));
  const found: { id: string; at: number }[] = [];
  try {
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      found.push({
        id: name.slice(0, -".jsonl".length),
        at: (await stat(join(dir, name))).mtimeMs,
      });
    }
  } catch {
    return [];
  }
  return found.sort((a, b) => b.at - a.at).map((each) => each.id);
}

/** Words a folder's name gives, e.g. "personal-website" → "personal website". */
function wordsFor(folder: string): string[] {
  const name = basename(folder).trim().toLowerCase();
  const spaced = normalize(name);
  return spaced !== "" && spaced !== name ? [spaced] : [];
}

async function exists(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Each project once, in a folder that is there. A list written before folders kept a space at
 * the end of their name points next to the real folder: the one Claude Code used is taken.
 */
async function resolveFolders(projects: Project[], seen: string[]): Promise<Project[]> {
  const out: Project[] = [];
  for (const project of projects) {
    let folder = project.folder;
    if (!(await exists(folder))) {
      folder = seen.find((each) => each !== folder && sameFolder(each, folder)) ?? folder;
    }
    if (out.some((other) => sameFolder(other.folder, folder))) continue;
    out.push({ ...project, folder });
  }
  return out;
}

const maxAbout = 120;

/**
 * One line on what a folder's project is, from its README or CLAUDE.md: the first line of
 * prose, without headings, badges or markup. Undefined when neither file says.
 */
export async function aboutFromFolder(folder: string): Promise<string | undefined> {
  for (const name of ["README.md", "readme.md", "Readme.md", "CLAUDE.md"]) {
    let text: string;
    try {
      const handle = await open(join(folder, name), "r");
      try {
        const buffer = Buffer.alloc(8 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        text = buffer.toString("utf8", 0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
    let fenced = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("```")) {
        fenced = !fenced;
        continue;
      }
      if (fenced || line === "" || /^(?:#|!\[|\[!\[|<|>|---|===|\||[-*] \[)/.test(line)) continue;
      const plain = line
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[*_`]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (plain.length < 12) continue;
      return plain.length > maxAbout ? `${plain.slice(0, maxAbout - 1)}…` : plain;
    }
  }
  return undefined;
}

export function createProjects(options: ProjectsOptions): Projects {
  const home = options.home ?? homedir();
  const history = options.claudeProjects ?? join(home, ".claude", "projects");
  const excluded = (folder: string) => notAProject(folder, home, options.exclude);
  let projects: Project[] = [];
  /** What each folder's README says it is, read once. */
  const abouts = new Map<string, string | undefined>();
  /** Every folder Claude Code was seen in, exactly as it was. */
  const seen = new Set<string>();

  const offeredFile = options.offeredFile ?? join(dirname(options.file), ".projects-offered.json");

  const read = async (): Promise<string | undefined> => {
    try {
      return await readFile(options.file, "utf8");
    } catch {
      return undefined;
    }
  };

  /** Every folder projects.md has listed, so one the user took out stays out. */
  const readOffered = async (): Promise<Set<string>> => {
    try {
      const list: unknown = JSON.parse(await readFile(offeredFile, "utf8"));
      return new Set(Array.isArray(list) ? list.filter((each) => typeof each === "string") : []);
    } catch {
      return new Set();
    }
  };

  /** Adds new folders to projects.md, after what is there; never rewrites the user's lines. */
  const add = async (folders: string[]) => {
    const text = await read();
    const known = parseProjects(text ?? "", home);
    // Without projects.md the list starts over, and every folder may be offered again.
    const offered = text === undefined ? new Set<string>() : await readOffered();
    const offeredBefore = offered.size;
    const fresh: Project[] = [];
    for (const folder of folders) {
      if (excluded(folder) || known.some((project) => sameFolder(project.folder, folder))) continue;
      if (offered.has(folder.trimEnd())) continue;
      if (fresh.some((project) => sameFolder(project.folder, folder))) continue;
      try {
        if (!(await stat(folder)).isDirectory()) continue;
      } catch {
        continue;
      }
      const names = new Set([...known, ...fresh].map((project) => project.name));
      const base = basename(folder).trim();
      let name = base;
      for (let count = 2; names.has(name); count += 1) name = `${base}-${count}`;
      fresh.push({ name, folder, words: wordsFor(folder) });
    }
    if (fresh.length > 0 || text === undefined) {
      const sections = fresh.map((project) => section(project, home)).join("\n\n");
      const before = text ?? header;
      await writeFile(
        options.file,
        `${before.trimEnd()}\n${sections === "" ? "" : `\n${sections}\n`}`,
      );
    }
    for (const project of [...known, ...fresh]) offered.add(project.folder.trimEnd());
    if (offered.size !== offeredBefore || text === undefined) {
      await writePrivateFile(offeredFile, `${JSON.stringify([...offered], null, 2)}\n`);
    }
    for (const folder of folders) seen.add(folder);
    const listed = await resolveFolders(parseProjects((await read()) ?? "", home), [...seen]);
    // A project without an about line is described by its own README, for Claude choosing
    // where a request belongs. Only in memory: projects.md stays as the user wrote it.
    projects = await Promise.all(
      listed.map(async (project) => {
        if (project.about !== undefined) return project;
        let about = abouts.get(project.folder);
        if (!abouts.has(project.folder)) {
          about = await aboutFromFolder(project.folder);
          abouts.set(project.folder, about);
        }
        return about === undefined ? project : { ...project, about };
      }),
    );
  };

  return {
    list: () => projects.map((project) => ({ ...project, words: [...project.words] })),

    async refresh() {
      const found: { folder: string; at: number }[] = [];
      try {
        for (const name of await readdir(history)) {
          const seen = await historyFolder(join(history, name));
          if (seen !== undefined) found.push(seen);
        }
      } catch {
        // No Claude Code history yet.
      }
      found.sort((a, b) => b.at - a.at);
      await add(found.map((entry) => entry.folder));
    },

    async learn(folder) {
      if (projects.some((project) => project.folder === folder)) return;
      await add([folder]);
    },

    named(words) {
      const said = ` ${normalize(words)} `;
      return projects.filter((project) =>
        [project.name, ...project.words].some((phrase) => {
          const wanted = normalize(phrase);
          if (wanted === "" || common.has(wanted) || wanted.length < 3) return false;
          // "Varys" is said to wake Varys, so it means the project only as "the Varys repo".
          if (wanted === "varys")
            return /\bvarys (repo|repository|project|code|codebase)\b/.test(said);
          return said.includes(` ${wanted} `);
        }),
      );
    },
  };
}
