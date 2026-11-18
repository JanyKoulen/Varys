import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { profileMaxChars, readProfile, startProfile } from "../../src/memory/profile.js";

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
    const written = await startProfile(file, "User One", [
      { label: "Work", text: "i build  Varys", dated: new Date(2026, 10, 18) },
      { label: "Quiet", text: "When I'm on a call!" },
    ]);
    expect(written).toBe(true);
    expect(await readFile(file, "utf8")).toBe(
      "Name: User One.\nWork: (Nov 2026) I build Varys.\nQuiet: When I'm on a call!\n",
    );
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("happens once: a profile with something in it is kept", async () => {
    const file = join(folder, "profile.md");
    await writeFile(file, "- Likes tea\n");
    expect(await startProfile(file, "User One", [{ label: "Work", text: "Varys" }])).toBe(false);
    expect(await readFile(file, "utf8")).toBe("- Likes tea\n");
    expect(await startProfile(join(folder, "new.md"), "User One", [])).toBe(false);
  });
});
