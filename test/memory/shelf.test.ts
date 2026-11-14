import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { varysPaths } from "../../src/core/paths.js";
import { createShelf, type Shelf, type ShelfOptions, shelfFile } from "../../src/memory/shelf.js";

const hour = 3_600_000;

describe("shelf", () => {
  let home: string;
  let file: string;
  let shelves: Shelf[] = [];
  const shelfWith = (options: Omit<ShelfOptions, "file"> = {}) => {
    const shelf = createShelf({ file, ...options });
    shelves.push(shelf);
    return shelf;
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-shelf-"));
    file = shelfFile(varysPaths({ VARYS_HOME: home }));
  });

  afterEach(async () => {
    // Writes still in flight would land in the folder being removed.
    await Promise.all(shelves.map((shelf) => shelf.flush()));
    shelves = [];
    await rm(home, { recursive: true, force: true });
  });

  it("lives in the place's folder, home by default", () => {
    expect(file).toBe(join(home, "places", "home", "shelf.json"));
    expect(shelfFile({ home }, "office")).toBe(join(home, "places", "office", "shelf.json"));
  });

  it("keeps one entry per session and task, updated in place", async () => {
    let clock = 1000;
    const shelf = shelfWith({ now: () => clock });
    shelf.session({ id: "s1", name: "game", sessionId: "s1", state: "working", lastActive: 1000 });
    shelf.task("walk-in-1", "walk-in", "working");
    clock = 2000;
    shelf.asked("what's running?");
    shelf.task("walk-in-1", "walk-in", "done", "Welcome back.");
    shelf.session({ id: "a1", name: "game", sessionId: "s1", state: "waiting", lastActive: 3000 });
    await shelf.flush();

    expect(shelf.entries()).toEqual([
      { kind: "asked", id: "2000-1", since: 2000, at: 2000, title: "what's running?" },
      {
        kind: "task",
        id: "walk-in-1",
        since: 1000,
        at: 2000,
        title: "walk-in",
        state: "done",
        note: "Welcome back.",
      },
      {
        kind: "session",
        id: "s1",
        since: 1000,
        at: 3000,
        title: "game",
        state: "waiting",
        session: { id: "a1", name: "game", sessionId: "s1", state: "waiting", lastActive: 3000 },
      },
    ]);
    const written = JSON.parse(await readFile(file, "utf8"));
    expect(written.entries).toEqual(shelf.entries());
  });

  it("drops entries a day after they last changed", () => {
    let clock = 0;
    const shelf = shelfWith({ now: () => clock });
    shelf.asked("play some jazz");
    clock = 10 * hour;
    shelf.task("t1", "email my sister", "done");
    clock = 25 * hour;
    expect(shelf.entries().map((entry) => entry.title)).toEqual(["email my sister"]);
    clock = 35 * hour;
    expect(shelf.entries()).toEqual([]);
  });

  it("reads the day so far after a restart, and starts empty from a broken file", async () => {
    let clock = 5 * hour;
    const before = shelfWith({ now: () => clock });
    before.session({ id: "s1", name: "api", sessionId: "s1", lastActive: clock });
    before.asked("check the build");
    await before.flush();

    clock = 6 * hour;
    const after = shelfWith({ now: () => clock });
    await after.load();
    expect(after.sessions()).toEqual([
      { id: "s1", name: "api", sessionId: "s1", lastActive: 5 * hour },
    ]);
    expect(after.entries()).toHaveLength(2);

    await writeFile(file, "{ not json");
    const broken = shelfWith({ now: () => clock });
    await broken.load();
    expect(broken.entries()).toEqual([]);
  });

  it("keeps a session that checked in while Varys started, and the day so far", async () => {
    let clock = 5 * hour;
    const before = shelfWith({ now: () => clock });
    before.asked("check the build");
    await before.flush();

    // After a restart, a session's hook reaches Varys before it has read the shelf.
    clock = 6 * hour;
    const after = shelfWith({ now: () => clock });
    after.session({ id: "s2", name: "web", sessionId: "s2", lastActive: clock });
    // Starting up took longer than the shelf waits before it writes.
    await after.flush();
    await after.load();
    expect(after.entries().map((entry) => entry.title)).toEqual(["check the build", "web"]);
    const saved = JSON.parse(await readFile(file, "utf8")) as { entries: { title: string }[] };
    expect(saved.entries.map((entry) => entry.title)).toEqual(["check the build", "web"]);
  });

  it("keeps notes short", () => {
    const shelf = shelfWith();
    shelf.task("t1", "summary", "done", "word ".repeat(200));
    expect(shelf.entries()[0]?.note?.length).toBeLessThanOrEqual(300);
  });
});
