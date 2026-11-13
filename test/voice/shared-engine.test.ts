import { describe, expect, it } from "vitest";
import { sharedEngine } from "../../src/voice/shared-engine.js";

describe("sharedEngine", () => {
  it("loads once, on first use", async () => {
    let loads = 0;
    const engine = sharedEngine(async () => ({ id: ++loads }));
    expect(loads).toBe(0);
    const [a, b] = await Promise.all([engine.ready(), engine.run(async (ready) => ready.id)]);
    expect(a.id).toBe(1);
    expect(b).toBe(1);
    expect(loads).toBe(1);
  });

  it("tries loading again after a failure, e.g. once the model is downloaded", async () => {
    let attempts = 0;
    const engine = sharedEngine(async () => {
      attempts++;
      if (attempts === 1) throw new Error("not installed");
      return "engine";
    });
    await expect(engine.ready()).rejects.toThrow("not installed");
    await expect(engine.run(async (ready) => ready)).resolves.toBe("engine");
  });

  it("runs jobs one at a time, and a failed job doesn't hold up the next", async () => {
    const events: string[] = [];
    const engine = sharedEngine(async () => "engine");
    const job = (name: string, fail = false) =>
      engine.run(async () => {
        events.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
        events.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([job("a", true), job("b")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    expect(events).toEqual(["start a", "end a", "start b", "end b"]);
  });
});
