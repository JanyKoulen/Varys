import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { profileMaxChars, readProfile } from "../../src/routines/profile.js";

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
