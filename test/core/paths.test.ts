import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generalFolder, photosFolder, varysHome, varysPaths } from "../../src/core/paths.js";

describe("varys paths", () => {
  it("defaults to ~/.varys", () => {
    expect(varysHome({})).toBe(join(homedir(), ".varys"));
  });

  it("ignores an empty VARYS_HOME", () => {
    expect(varysHome({ VARYS_HOME: "" })).toBe(join(homedir(), ".varys"));
  });

  it("uses VARYS_HOME and resolves relative paths", () => {
    const absolute = resolve("varys-test-home");
    expect(varysHome({ VARYS_HOME: absolute })).toBe(absolute);
    expect(varysHome({ VARYS_HOME: "varys-test-home" })).toBe(absolute);
  });

  it("keeps settings out of sight, and what the user reads in the general folder", () => {
    const home = resolve("varys-test-home");
    const general = join(home, "Varys General");
    const paths = varysPaths({ VARYS_HOME: home });
    expect(paths).toEqual({
      home,
      config: join(home, "config.json"),
      routines: join(general, "routines"),
      agent: general,
      memory: join(general, "memory"),
      frames: join(general, ".frames"),
      photos: join(home, "photos"),
      certs: join(home, "certs"),
      models: join(home, "models"),
      state: join(home, "state.json"),
      logs: join(home, "logs"),
      places: join(home, "places"),
    });
  });

  it("keeps photos in the user's Pictures folder", () => {
    expect(photosFolder({})).toBe(join(homedir(), "Pictures", "Varys"));
  });

  it("puts the general folder in the user's home folder, or where VARYS_GENERAL says", () => {
    expect(generalFolder({})).toBe(join(homedir(), "Varys General"));
    expect(generalFolder({ VARYS_GENERAL: "elsewhere" })).toBe(resolve("elsewhere"));
  });
});
