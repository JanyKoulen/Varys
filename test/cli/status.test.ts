import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/command.js";
import { run } from "../../src/cli/run.js";
import { type ControlClient, NotRunningError } from "../../src/control/control-client.js";
import { varysPaths } from "../../src/core/paths.js";

type Running = Pick<ControlClient, "places" | "agents" | "watches">;

const home = {
  id: "home",
  name: "This computer",
  chosen: {},
  using: {
    microphone: { id: "mac-audio", name: "Mac microphone" },
    camera: { id: "computer", name: "FaceTime camera" },
    speaker: { id: "mac-audio", name: "Mac speakers" },
  },
  options: { microphone: [], camera: [], speaker: [] },
};

function running(overrides: Partial<Running> = {}): Running {
  return {
    places: async () => [home],
    agents: async () => [],
    watches: async () => [],
    ...overrides,
  };
}

async function status(client: Running) {
  const out: string[] = [];
  const err: string[] = [];
  const context: CommandContext = {
    output: { out: (line) => out.push(line), err: (line) => err.push(line) },
    paths: varysPaths({ VARYS_HOME: "/nowhere" }),
    client: client as ControlClient,
    env: {},
    readStdin: async () => "",
  };
  const code = await run(["status"], context.output, context);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("varys status", () => {
  it("says Varys runs, what hears, sees and speaks in each place, and that no agents are open", async () => {
    expect(await status(running())).toEqual({
      code: 0,
      out: [
        "Varys is running.",
        "  This computer: hears with Mac microphone, sees with FaceTime camera, speaks through Mac speakers",
        "  Agents: none open",
      ].join("\n"),
      err: "",
    });
  });

  it("says what is off in a place, what each open agent is doing and what Varys waits for", async () => {
    const kitchen = {
      ...home,
      id: "kitchen",
      name: "Kitchen",
      using: { microphone: { id: "phone", name: "Sam's iPhone" } },
    };
    const client = running({
      places: async () => [home, kitchen],
      agents: async () => [
        { id: "a1", name: "app", state: "working", lastActive: 0 },
        { id: "a2", name: "website", state: "approval", lastActive: 0 },
        { id: "a3", name: "notes", lastActive: 0 },
      ],
      watches: async () => [
        { id: "w1", event: "doorbell", by: "Claude", until: 0 },
        { id: "w2", event: "person", place: "Kitchen", by: "app", until: 0 },
      ],
    });
    const { code, out } = await status(client);
    expect(code).toBe(0);
    expect(out.split("\n").slice(2)).toEqual([
      "  Kitchen: hears with Sam's iPhone, sees nothing, says nothing",
      "  Agents: app (working), website (needs your approval), notes",
      "  Waiting once for: doorbell, person in Kitchen",
    ]);
  });

  it("says how to start Varys when it isn't running", async () => {
    const off = async () => {
      throw new NotRunningError();
    };
    expect(await status({ places: off, agents: off, watches: off })).toEqual({
      code: 1,
      out: "",
      err: "Varys isn't running. `varys start` starts it, or `varys` alone opens the live view and starts it.",
    });
  });
});
