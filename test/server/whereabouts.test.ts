import { describe, expect, it } from "vitest";
import { createWhereabouts, staleMs } from "../../src/server/whereabouts.js";

describe("whereabouts", () => {
  it("knows nothing until a sign comes", () => {
    expect(createWhereabouts().now(0)).toBeUndefined();
  });

  it("keeps when the user got to a spot while signs from it go on", () => {
    const where = createWhereabouts();
    where.seen("computer", 1000);
    where.seen("computer", 60_000);
    expect(where.now(61_000)).toEqual({ spot: "computer", since: 1000, last: 60_000 });
  });

  it("counts a move to another spot, or a return after being away, as an arrival", () => {
    const where = createWhereabouts();
    where.seen("computer", 1000);
    where.seen("phone", 2000);
    expect(where.now(2000)?.since).toBe(2000);
    where.seen("phone", 2000 + staleMs + 1);
    expect(where.now(2000 + staleMs + 1)?.since).toBe(2000 + staleMs + 1);
  });

  it("drops a sign older than the last one", () => {
    const where = createWhereabouts();
    where.seen("phone", 5000);
    where.seen("computer", 4000);
    expect(where.now(5000)?.spot).toBe("phone");
  });

  it("goes stale a while after the last sign", () => {
    const where = createWhereabouts();
    where.seen("computer", 0);
    expect(where.now(staleMs - 1)?.spot).toBe("computer");
    expect(where.now(staleMs)).toBeUndefined();
    expect(where.last()?.spot).toBe("computer");
  });
});
