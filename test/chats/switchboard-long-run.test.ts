import { randomBytes } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createAgentRegistry } from "../../src/chats/agent-registry.js";
import { createSwitchboard } from "../../src/chats/switchboard.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const heap = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};

describe("switchboard over a long run", () => {
  it("lets go of a session's last reply once the session has ended and been forgotten", async () => {
    let clock = 0;
    const agents = createAgentRegistry({ now: () => clock });
    const switchboard = createSwitchboard({
      agents,
      send: async () => ({ sent: true }),
      speak: async () => {},
      busy: () => false,
      log: () => {},
      now: () => clock,
    });

    // A busy month or two of chats; a reply comes from the Stop hook, at most 800 characters.
    const sessions = 20_000;
    const replyBytes = 800;
    const before = heap();
    for (let index = 0; index < sessions; index += 1) {
      // One chat of the user's: it starts, ends its turn with a long last message, and closes.
      const id = `session-${index}`;
      const status = agents.update({
        sessionId: id,
        folder: `/code/project-${index % 7}`,
        state: "idle",
        harness: "claude-code",
      });
      if (status === undefined) throw new Error("no session");
      // Each reply its own text, as real ones are.
      const reply = randomBytes(replyBytes / 2).toString("hex");
      await switchboard.finished(status, reply);
      agents.checkOut(status.id);
      clock += 5 * 60_000;
    }
    // Two days later every one of those chats is long gone, from the registry too.
    clock += 2 * 24 * 3_600_000;
    const today = agents.update({ sessionId: "today", folder: "/code/today", state: "idle" });
    expect(agents.get("session-0")).toBeUndefined();
    expect(agents.list().map((agent) => agent.id)).toEqual(["today"]);
    // A chat of today's ends its turn.
    if (today !== undefined) await switchboard.finished(today, "Done.");

    const grown = heap() - before;
    // 20,000 replies of 800 characters are 16 MB; none is needed once its session is gone.
    expect(grown).toBeLessThan(4_000_000);
    switchboard.stop();
  });
});
