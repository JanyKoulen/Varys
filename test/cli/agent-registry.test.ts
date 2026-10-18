import { describe, expect, it } from "vitest";
import { createAgentRegistry } from "../../src/cli/agent-registry.js";

const app = { id: "a1", name: "Claude in my-app" };
const site = { id: "a2", name: "Claude in website" };

describe("agent registry", () => {
  it("passes a message to the agent that spoke last, or the one named", async () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock });
    const appPoll = registry.poll(app, 1000);
    const sitePoll = registry.poll(site, 1000);
    registry.spoke(site);
    clock = 10;
    registry.spoke(app);

    expect(registry.tell("the zap is still there")).toEqual(app);
    expect(await appPoll).toEqual(["the zap is still there"]);

    expect(registry.tell("deploy it", "the website one")).toEqual(site);
    expect(await sitePoll).toEqual(["deploy it"]);
  });

  it("keeps messages until the agent polls, and drops agents that stopped polling", async () => {
    let clock = 0;
    const registry = createAgentRegistry({ now: () => clock, staleMs: 1000 });
    expect(registry.tell("anyone?")).toBeUndefined();
    await registry.poll(app, 0);
    registry.tell("one");
    registry.tell("two");
    expect(await registry.poll(app, 1000)).toEqual(["one", "two"]);
    clock = 5000;
    expect(registry.list()).toEqual([]);
  });

  it("answers a waiting poll when it is cancelled", async () => {
    const registry = createAgentRegistry();
    const stop = new AbortController();
    const poll = registry.poll(app, 60_000, stop.signal);
    stop.abort();
    expect(await poll).toEqual([]);
  });
});
