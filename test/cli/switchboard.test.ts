import { describe, expect, it } from "vitest";
import { createAgentRegistry } from "../../src/cli/agent-registry.js";
import { bundle, createSwitchboard, spokenRequest } from "../../src/cli/switchboard.js";

const task = (said: string) =>
  `The user asked Varys, by voice: "${said}"\n\nRecent conversation (transcribed speech, may contain mistakes):\nUser: ${said}`;

function setup() {
  const agents = createAgentRegistry();
  agents.checkIn({ agent: { id: "web", name: "Claude in web" }, canReceive: true, role: "tester" });
  agents.checkIn({ agent: { id: "old", name: "Codex in old" }, canReceive: false });
  const spoken: string[] = [];
  const switchboard = createSwitchboard({
    agents,
    speak: async (text) => {
      spoken.push(text);
    },
    busy: () => false,
    log: () => {},
  });
  return { agents, switchboard, spoken };
}

describe("switchboard", () => {
  it("reads the request out of the conversation's task", () => {
    expect(spokenRequest(task("Okay, please tell it to stop"))).toBe("tell it to stop");
  });

  it("leaves requests that aren't for a known agent to the voice agent", () => {
    const { switchboard } = setup();
    expect(switchboard.route(task("tell me a joke"))).toBeUndefined();
    expect(switchboard.route(task("let me know when the build is done"))).toBeUndefined();
    expect(switchboard.route(task("tell Sam I'm running late"))).toBeUndefined();
    expect(switchboard.route(task("let me talk to my mum"))).toBeUndefined();
  });

  it("passes 'let the tester know…' and 'ask the tester…' on as one line", async () => {
    const { agents, switchboard } = setup();
    switchboard.route(task("let the tester know that main is green"));
    switchboard.route(task("ask the tester whether the flaky test is fixed"));
    const agent = { id: "web", name: "Claude in web" };
    expect(await agents.poll(agent, 0)).toEqual([
      "main is green.",
      "the user asks: whether the flaky test is fixed.",
    ]);
  });

  it("says when the agent named can't take messages", () => {
    const { switchboard } = setup();
    expect(switchboard.route(task("tell codex in old to stop"))).toContain("can't take messages");
    expect(switchboard.route(task("let me talk to codex in old"))).toContain("can't take messages");
    expect(switchboard.focus()).toBeUndefined();
  });

  it("keeps fyi news until the user checks on the agents", async () => {
    const { switchboard, spoken } = setup();
    await switchboard.deliver({ id: "web", name: "Claude in web" }, "cache is warm", "fyi");
    expect(spoken).toEqual([]);
    expect(switchboard.route(task("how are my agents doing"))).toContain(
      "Claude in web says: cache is warm.",
    );
    expect(switchboard.route(task("how are my agents doing"))).not.toContain("cache is warm");
  });

  it("bundles lines by agent", () => {
    const web = { id: "web", name: "Claude in web" };
    const api = { id: "api", name: "Claude in api" };
    expect(
      bundle([
        { agent: web, text: "one" },
        { agent: api, text: "two!" },
        { agent: web, text: "three" },
      ]),
    ).toBe("Claude in web says: one. three. Claude in api says: two!");
  });
});
