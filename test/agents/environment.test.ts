import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentEnvironment,
  extraPathDirectories,
  userSessionEnvironment,
  userToolsVariable,
} from "../../src/agents/environment.js";
import type { ToolGrant } from "../../src/core/providers.js";

const run = (runId: string, tools: ToolGrant[] = []) => ({ runId, tools });

describe("agentEnvironment", () => {
  it("marks the run and keeps the rest of the environment", () => {
    const env = agentEnvironment({ HOME: "/home/user", PATH: "/usr/bin" }, run("run-7"), {
      EXTRA: "1",
    });
    expect(env.VARYS_RUN).toBe("run-7");
    expect(env.HOME).toBe("/home/user");
    expect(env.EXTRA).toBe("1");
  });

  it("appends the usual agent install folders to PATH once", () => {
    const [first] = extraPathDirectories();
    const env = agentEnvironment({ PATH: ["/usr/bin", first].join(delimiter) }, run("run-1"));
    const entries = (env.PATH ?? "").split(delimiter);
    expect(entries[0]).toBe("/usr/bin");
    for (const directory of extraPathDirectories()) {
      expect(entries.filter((entry) => entry === directory)).toHaveLength(1);
    }
  });

  it("keeps the PATH variable's existing name", () => {
    const env = agentEnvironment({ Path: "C:\\Windows" }, run("run-1"));
    expect(env.Path?.startsWith("C:\\Windows")).toBe(true);
    expect(env.PATH).toBeUndefined();
  });

  it("does not let callers override VARYS_RUN", () => {
    const env = agentEnvironment({ VARYS_RUN: "old" }, run("run-2"), { VARYS_RUN: "other" });
    expect(env.VARYS_RUN).toBe("run-2");
  });

  it("says when the run has the user's own tools, and only then", () => {
    expect(agentEnvironment({}, run("run-3", [{ kind: "user" }]))[userToolsVariable]).toBe("1");
    const narrow = run("run-4", [{ kind: "mcp", server: "varys", tools: ["when"] }]);
    // Not even when Varys itself was started with it set.
    expect(
      agentEnvironment({ [userToolsVariable]: "1" }, narrow)[userToolsVariable],
    ).toBeUndefined();
    expect(
      agentEnvironment({}, narrow, { [userToolsVariable]: "1" })[userToolsVariable],
    ).toBeUndefined();
  });
});

describe("userSessionEnvironment", () => {
  it("leaves VARYS_RUN out, so the session's hooks report it like the user's own", () => {
    const env = userSessionEnvironment({ HOME: "/home/user", PATH: "/usr/bin", VARYS_RUN: "r" });
    expect(env.VARYS_RUN).toBeUndefined();
    expect(env.HOME).toBe("/home/user");
    expect((env.PATH ?? "").split(delimiter)).toEqual(["/usr/bin", ...extraPathDirectories()]);
  });
});
