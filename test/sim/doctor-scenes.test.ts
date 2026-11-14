import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../../src/setup/config.js";
import { doctor } from "../../src/setup/doctor.js";
import type { AgentScript } from "./agent.js";
import type { LiveBrain } from "./gpt-live.js";
import { createSim, type Sim } from "./sim.js";

// `varys doctor` while Varys runs: it reads the places and sessions from the running Varys and
// checks that each open session can take the user's words, without sending them anything.

const brain: LiveBrain = () => ({ say: "Sure.", handOff: true });

const agent: AgentScript = async () => ({ ok: true, spoken: "Done." });

describe("doctor scenes", () => {
  let sim: Sim | undefined;

  afterEach(async () => {
    await sim?.stop();
    sim = undefined;
  });

  it("checks the devices each place uses and every open session's inbox", async () => {
    const s = await createSim({ live: brain, agent });
    sim = s;
    const game = s.sessionHooks("g1", "/Users/alex/code/game", 501);
    const api = s.sessionHooks("a1", "/Users/alex/code/api", 502);
    const old = s.sessionHooks("o1", "/Users/alex/code/old", 503, { inbox: false });
    await game.starts();
    await api.starts();
    await old.starts();
    api.crashes();
    await s.wait(1000);

    await writeFile(s.paths.config, JSON.stringify(defaultConfig("local", "claude-code")));
    const lines: string[] = [];
    const errors: string[] = [];
    await doctor({
      paths: s.paths,
      output: { out: (line) => lines.push(line), err: (line) => errors.push(line) },
      env: {},
      userHome: s.paths.home,
      cliCommand: ["node", "/opt/varys/cli/main.js"],
      agentStatus: async (name) => (name === "codex" ? { ok: false } : { ok: true }),
      run: async (_command, args) => ({
        code: 0,
        stdout:
          args[0] === "--version" ? "2.1.304 (Claude Code)" : "varys: /opt/varys/cli/main.js mcp",
      }),
      sensors: async () => [{ name: "Phone", connected: true, camera: true, microphone: true }],
      places: () => s.app.control.places(),
      agents: () => s.app.control.agents(),
      probeInbox: s.inboxAnswers,
      models: async () => [],
    });

    expect(errors).toEqual([]);
    expect(lines).toContain(
      "✓ Phone: microphone Phone (automatic), camera Phone (automatic), speaker Phone (automatic)",
    );
    expect(lines).toContain("✓ Sessions that take your words: game");
    const text = lines.join("\n");
    expect(text).toContain("- api's inbox doesn't answer; the session may have closed.");
    expect(text).toContain("- old can't take messages.");
    // Checking sent nothing.
    expect(game.inbox).toEqual([]);
  });
});
