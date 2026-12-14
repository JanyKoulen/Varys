import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { autoAllowed, inTemp, plainWords, tempRoots } from "../../src/chats/auto-allow.js";

describe("plainWords", () => {
  it("splits a plain command, and refuses anything more", () => {
    expect(plainWords(`rm -f '/tmp/a b.png' "/tmp/c"`)).toEqual([
      "rm",
      "-f",
      "/tmp/a b.png",
      "/tmp/c",
    ]);
    expect(plainWords("rm /tmp/a && rm ~/b")).toBeUndefined();
    expect(plainWords("rm /tmp/a; rm -rf ~")).toBeUndefined();
    expect(plainWords("rm $(cat list)")).toBeUndefined();
    expect(plainWords("rm /tmp/a > /dev/null")).toBeUndefined();
    expect(plainWords("X=1 rm /tmp/a")).toBeUndefined();
    expect(plainWords("rm 'unclosed")).toBeUndefined();
  });

  it("refuses what the shell still runs or expands inside double quotes", () => {
    expect(plainWords('rm "/tmp/a$(rm -rf ~)"')).toBeUndefined();
    expect(plainWords('rm "/tmp/a`reboot`"')).toBeUndefined();
    expect(plainWords('rm "/tmp/$HOME"')).toBeUndefined();
    expect(plainWords('rm "/tmp/a\\"')).toBeUndefined();
    // Single quotes keep everything as it is.
    expect(plainWords("rm '/tmp/a$(b)'")).toEqual(["rm", "/tmp/a$(b)"]);
  });
});

describe("autoAllowed", () => {
  let scratch: string;
  let roots: string[];
  const project = join(homedir(), "varys-auto-allow-test-never-created");

  beforeEach(async () => {
    roots = await tempRoots();
    scratch = await mkdtemp(join(tmpdir(), "varys-auto-allow-"));
    await writeFile(join(scratch, "shot.png"), "x");
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  const bash = (command: string, cwd = project) => autoAllowed("Bash", { command }, cwd, roots);

  it("asks before a temp-folder rm whose double-quoted path would run a command", async () => {
    expect(await bash(`rm "${join(scratch, "a$(rm -rf ~)")}"`)).toBeUndefined();
    expect(await bash(`rm "${join(scratch, "a`reboot`")}"`)).toBeUndefined();
  });

  // A shell reads the backslashes of a Windows path as escapes, so Varys asks for those.
  it.skipIf(process.platform === "win32")(
    "allows removing Claude's scratch files in the temp folder",
    async () => {
      expect(await bash(`rm ${join(scratch, "shot.png")}`)).toBeDefined();
      expect(await bash(`rm -rf ${scratch}`)).toBeDefined();
      expect(await bash(`rm -f ${join(scratch, "gone-already.txt")}`)).toBeDefined();
      expect(await bash(`rm ${join(scratch, "*.png")}`)).toBeDefined();
      expect(await bash("rm shot.png", scratch)).toBeDefined();
      expect(await bash(`mkdir -p ${join(scratch, "new")}`)).toBeDefined();
    },
  );

  it("allows writing a new file in the temp folder", async () => {
    expect(
      await autoAllowed("Write", { file_path: join(scratch, "n.txt") }, project, roots),
    ).toBeDefined();
  });

  it("asks for anything outside the temp folder", async () => {
    expect(await bash(`rm ${join(homedir(), "notes.txt")}`)).toBeUndefined();
    expect(await bash("rm notes.txt")).toBeUndefined();
    expect(
      await bash(`rm ${join(scratch, "shot.png")} ${join(homedir(), "notes.txt")}`),
    ).toBeUndefined();
    // Climbs out of the temp folder with "..", however deep it is: on a Mac it is in /var/folders.
    const up = scratch.split(sep).filter(Boolean).fill("..").join(sep);
    expect(await bash(`rm -rf ${scratch}${sep}${up}${sep}home`)).toBeUndefined();
    // A temp folder that isn't inside another one, such as /tmp when TMPDIR is under it.
    const outer = roots.find((root) => !roots.some((other) => root.startsWith(`${other}${sep}`)));
    expect(await bash(`rm -rf ${outer}`)).toBeUndefined();
    expect(await bash(`rm -rf ${join(outer ?? "/tmp", "*")}`)).toBeUndefined();
    expect(await bash(`rm -rf ${scratch} && rm -rf ${homedir()}`)).toBeUndefined();
    expect(await bash(`rm --no-preserve-root ${scratch}`)).toBeUndefined();
    expect(await bash(`cp ${join(scratch, "shot.png")} ${scratch}/b.png`)).toBeUndefined();
    expect(await bash("rm")).toBeUndefined();
    expect(
      await autoAllowed("Write", { file_path: join(project, "a.ts") }, project, roots),
    ).toBeUndefined();
  });

  it("follows links out of the temp folder, and then asks", async (context) => {
    const outside = await mkdtemp(join(process.cwd(), ".auto-allow-outside-"));
    try {
      // A checkout inside the temp folder has no "outside" to link to.
      context.skip(await inTemp(outside, outside, roots));
      await mkdir(join(outside, "keep"));
      await symlink(outside, join(scratch, "link"));
      expect(await bash(`rm -rf ${join(scratch, "link", "keep")}`)).toBeUndefined();
      expect(await bash(`rm -rf ${join(scratch, "link")}/`)).toBeUndefined();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("asks when a link in the temp folder comes before ..", async (context) => {
    const outside = await mkdtemp(join(process.cwd(), ".auto-allow-outside-"));
    try {
      context.skip(await inTemp(outside, outside, roots));
      await mkdir(join(outside, "sub"));
      await writeFile(join(outside, "notes.txt"), "keep");
      await symlink(join(outside, "sub"), join(scratch, "link"));
      // The system reads this as notes.txt next to sub, outside the temp folder.
      const climb = join(scratch, "link") + sep + ".." + sep + "notes.txt";
      expect(await bash(`rm -f ${climb}`)).toBeUndefined();
      expect(await autoAllowed("Write", { file_path: climb }, project, roots)).toBeUndefined();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("asks before changing a temp file that is a hard link to another", async (context) => {
    const outside = await mkdtemp(join(process.cwd(), ".auto-allow-outside-"));
    try {
      context.skip(await inTemp(outside, outside, roots));
      await writeFile(join(outside, "notes.txt"), "keep");
      try {
        await link(join(outside, "notes.txt"), join(scratch, "notes.txt"));
      } catch {
        // The temp folder is on another disk, where no hard link can reach.
        context.skip();
      }
      const linked = join(scratch, "notes.txt");
      expect(await autoAllowed("Edit", { file_path: linked }, project, roots)).toBeUndefined();
      expect(await autoAllowed("Write", { file_path: linked }, project, roots)).toBeUndefined();
      // Removing it takes away only that name.
      if (process.platform !== "win32") expect(await bash(`rm ${linked}`)).toBeDefined();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("lets Varys's own say and ask through, but not look", async () => {
    expect(await autoAllowed("mcp__varys__say", {}, project, roots)).toBeDefined();
    expect(await autoAllowed("mcp__varys__look", {}, project, roots)).toBeUndefined();
    // The same tools from the Varys plugin.
    expect(await autoAllowed("mcp__plugin_varys_varys__ask", {}, project, roots)).toBeDefined();
    expect(await autoAllowed("mcp__plugin_varys_varys__look", {}, project, roots)).toBeUndefined();
    expect(await autoAllowed("mcp__gmail__send", {}, project, roots)).toBeUndefined();
  });
});

describe("tempRoots", () => {
  it("leaves out a TMPDIR that is the home folder or holds it", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-home-"));
    try {
      const realHome = await realpath(home);
      const roots = await tempRoots({ TMPDIR: home }, home);
      // Neither the home folder nor the temp folder it is in: the user's files would be in both.
      expect(roots.filter((root) => `${realHome}${sep}`.startsWith(`${root}${sep}`))).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
