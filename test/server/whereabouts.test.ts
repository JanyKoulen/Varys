import { describe, expect, it } from "vitest";
import { createWhereabouts, whereaboutsStaleMs } from "../../src/server/whereabouts.js";

describe("whereabouts", () => {
  it("knows nothing until a sign comes", () => {
    expect(createWhereabouts().now(0)).toBeUndefined();
  });

  it("keeps when the user got to a device while signs from it go on", () => {
    const where = createWhereabouts();
    where.seen("computer", 1000);
    where.seen("computer", 60_000);
    expect(where.now(61_000)).toEqual({ deviceId: "computer", since: 1000, last: 60_000 });
  });

  it("counts a move to another device, or a return after being away, as an arrival", () => {
    const where = createWhereabouts();
    where.seen("computer", 1000);
    where.seen("phone", 2000);
    expect(where.now(2000)?.since).toBe(2000);
    where.seen("phone", 2000 + whereaboutsStaleMs + 1);
    expect(where.now(2000 + whereaboutsStaleMs + 1)?.since).toBe(2000 + whereaboutsStaleMs + 1);
  });

  it("drops a sign older than the last one", () => {
    const where = createWhereabouts();
    where.seen("phone", 5000);
    where.seen("computer", 4000);
    expect(where.now(5000)?.deviceId).toBe("phone");
  });

  it("goes stale a while after the last sign", () => {
    const where = createWhereabouts();
    where.seen("computer", 0);
    expect(where.now(whereaboutsStaleMs - 1)?.deviceId).toBe("computer");
    expect(where.now(whereaboutsStaleMs)).toBeUndefined();
    expect(where.last()?.deviceId).toBe("computer");
  });
});
