import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rememberPrompt } from "../../src/agents/voice-delegate.js";
import {
  profileMaxChars,
  profileSection,
  readProfile,
  startProfile,
} from "../../src/memory/profile.js";

describe("readProfile", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-profile-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("is empty before there is a profile", async () => {
    expect(await readProfile(join(folder, "profile.md"))).toBe("");
  });

  it("reads the profile and clips it to the size limit", async () => {
    const file = join(folder, "profile.md");
    await writeFile(file, "\n- Works on Varys\n\n");
    expect(await readProfile(file)).toBe("- Works on Varys");
    await writeFile(file, "x".repeat(profileMaxChars + 500));
    expect(await readProfile(file)).toHaveLength(profileMaxChars + 1);
  });
});

describe("startProfile", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-profile-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("writes what the user said as lines under their name, dating what goes stale", async () => {
    const file = join(folder, "profile.md");
    await writeFile(file, "");
    const written = await startProfile(file, "Alex", [
      { label: "Work", text: "i build  Varys", dated: new Date(2026, 10, 18) },
      { label: "Quiet", text: "When I'm on a call!" },
    ]);
    expect(written).toBe(true);
    expect(await readFile(file, "utf8")).toBe(
      "Name: Alex.\nWork: (Nov 2026) I build Varys.\nQuiet: When I'm on a call!\n",
    );
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("happens once: a profile with something in it is kept", async () => {
    const file = join(folder, "profile.md");
    await writeFile(file, "- Likes tea\n");
    expect(await startProfile(file, "Alex", [{ label: "Work", text: "Varys" }])).toBe(false);
    expect(await readFile(file, "utf8")).toBe("- Likes tea\n");
    expect(await startProfile(join(folder, "new.md"), "Alex", [])).toBe(false);
  });
});

describe("profileSection", () => {
  const ways =
    "# Sam\n\n- Likes jazz.\n\n## Ways that worked\n- Spotify on a speaker: the app's Connect menu.";

  it("has a routine note what it worked out, and try the ways that worked first", () => {
    const section = profileSection(ways);
    expect(section).toContain('Try what "## Ways that worked" in the profile says first');
    expect(section).toContain("If it fails, find another way.");
    expect(section).toContain('add one short line under "## Ways that worked"');
    expect(section).toContain("fix it to what worked instead, or drop it");
  });

  it("in a conversation, tries the ways first and leaves the notes for the end", () => {
    const section = profileSection(ways, true);
    expect(section).toContain('Try what "## Ways that worked" in the profile says first');
    expect(section).not.toContain("add one short line");
    expect(rememberPrompt).toContain('add one short line under "## Ways that worked"');
  });

  it("at the end, keeps above all what the user corrected or Varys promised to remember", () => {
    expect(rememberPrompt).toContain("keep what they corrected or asked you to do from\nnow on");
    expect(rememberPrompt).toContain("anything you told them you would remember");
  });

  it("says nothing of ways to try while the profile has none", () => {
    expect(profileSection("# Sam")).not.toContain("Try what");
    expect(profileSection("")).not.toContain("Try what");
  });
});
