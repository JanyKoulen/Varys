import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { agentEnvironment, extraPathDirectories } from "../../src/agents/environment.js";

describe("agentEnvironment", () => {
  it("marks the run and keeps the rest of the environment", () => {
    const env = agentEnvironment({ HOME: "/home/user", PATH: "/usr/bin" }, "run-7", { EXTRA: "1" });
    expect(env.VARYS_RUN).toBe("run-7");
    expect(env.HOME).toBe("/home/user");
    expect(env.EXTRA).toBe("1");
  });

  it("appends the usual agent install folders to PATH once", () => {
    const [first] = extraPathDirectories();
    const env = agentEnvironment({ PATH: ["/usr/bin", first].join(delimiter) }, "run-1");
    const entries = (env.PATH ?? "").split(delimiter);
    expect(entries[0]).toBe("/usr/bin");
    for (const directory of extraPathDirectories()) {
      expect(entries.filter((entry) => entry === directory)).toHaveLength(1);
    }
  });

  it("keeps the PATH variable's existing name", () => {
    const env = agentEnvironment({ Path: "C:\\Windows" }, "run-1");
    expect(env.Path?.startsWith("C:\\Windows")).toBe(true);
    expect(env.PATH).toBeUndefined();
  });

  it("does not let callers override VARYS_RUN", () => {
    const env = agentEnvironment({ VARYS_RUN: "old" }, "run-2", { VARYS_RUN: "other" });
    expect(env.VARYS_RUN).toBe("run-2");
  });
});
