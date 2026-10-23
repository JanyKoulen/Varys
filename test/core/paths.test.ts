import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { varysHome, varysPaths } from "../../src/core/paths.js";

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

  it("puts all runtime data under the home folder", () => {
    const home = resolve("varys-test-home");
    const paths = varysPaths({ VARYS_HOME: home });
    expect(paths).toEqual({
      home,
      config: join(home, "config.json"),
      routines: join(home, "routines"),
      agent: join(home, "agent"),
      memory: join(home, "agent", "memory"),
      frames: join(home, "agent", "frames"),
      certs: join(home, "certs"),
      models: join(home, "models"),
      state: join(home, "state.json"),
      logs: join(home, "logs"),
      places: join(home, "places"),
    });
  });
});
