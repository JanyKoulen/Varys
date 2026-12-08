import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { builtInAgents } from "../../src/agents/kinds.js";
import { loadAgentKinds } from "../../src/setup/agent-config.js";

describe("loadAgentKinds", () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-agent-config-"));
    path = join(dir, "config.json");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const ids = async () => (await loadAgentKinds(path)).map((kind) => kind.id);
  const builtIn = builtInAgents.map((kind) => kind.id);

  it("adds the agents config.json adds to the built-in ones", async () => {
    await writeFile(path, JSON.stringify({ agent: { custom: { aider: { command: "aider" } } } }));
    expect(await ids()).toEqual([...builtIn, "aider"]);
  });

  it("reads the agent section even when another section has a mistake", async () => {
    const custom = { aider: { command: "aider" } };
    await writeFile(path, JSON.stringify({ agent: { custom }, places: "kitchen" }));
    expect(await ids()).toEqual([...builtIn, "aider"]);
  });

  it("keeps to the built-in agents when there is no file, or it can't be read", async () => {
    expect(await ids()).toEqual(builtIn);
    await writeFile(path, "{ not json");
    expect(await ids()).toEqual(builtIn);
    await writeFile(path, JSON.stringify({ agent: { custom: { aider: {} } } }));
    expect(await ids()).toEqual(builtIn);
  });
});
