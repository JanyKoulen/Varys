import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { run } from "../../src/cli/run.js";
import { stopRunningVarys } from "../../src/cli/stop-varys.js";
import {
  type ControlClient,
  ControlError,
  NotRunningError,
} from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";

/** A running Varys that stops `afterChecks` checks after it is asked to, or never. */
function varys(afterChecks: number | "never" = 0) {
  let asked = false;
  let checks = 0;
  const client = {
    async stop() {
      asked = true;
    },
    async sensors() {
      if (asked && afterChecks !== "never" && checks++ >= afterChecks) throw new NotRunningError();
      return [];
    },
  };
  return { client, asked: () => asked };
}

async function stop(client: Pick<ControlClient, "stop" | "sensors">) {
  const out: string[] = [];
  const err: string[] = [];
  const context: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: "/nowhere" }),
    client: client as ControlClient,
    env: {},
    readStdin: async () => "",
  };
  const code = await run(["stop"], context.output, context);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("varys stop", () => {
  it("stops the running Varys and waits until it has", async () => {
    const running = varys(2);
    expect(await stop(running.client)).toEqual({ code: 0, out: "Varys stopped.", err: "" });
    expect(running.asked()).toBe(true);
  });

  it("says so, and succeeds, when Varys isn't running", async () => {
    const client = {
      stop: async () => {
        throw new NotRunningError();
      },
      sensors: async () => {
        throw new NotRunningError();
      },
    };
    expect(await stop(client)).toEqual({ code: 0, out: "Varys isn't running.", err: "" });
  });

  it("says what went wrong when Varys refuses", async () => {
    const client = {
      stop: async () => {
        throw new ControlError("Varys didn't answer in time.");
      },
      sensors: async () => [],
    };
    expect(await stop(client)).toMatchObject({ code: 1, err: "Varys didn't answer in time." });
  });
});

describe("stopRunningVarys", () => {
  it("tells when Varys is still stopping after the wait", async () => {
    const running = varys("never");
    expect(await stopRunningVarys(running.client, { waitMs: 50, checkMs: 5 })).toBe("stopping");
  });

  it("tells when it stopped", async () => {
    expect(await stopRunningVarys(varys(0).client, { waitMs: 50, checkMs: 5 })).toBe("stopped");
  });
});
