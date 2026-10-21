import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACTIVITY_LIMIT, createActivityLog } from "../../src/server/activity.js";
import { messageQueue, ofType, openSocket, startTestServer, type TestServer } from "./helpers.js";

describe("activity log", () => {
  it("keeps the newest entries and tells listeners", () => {
    const log = createActivityLog(() => new Date("2026-10-18T08:30:00.000Z"));
    let changes = 0;
    const stop = log.onChange(() => {
      changes += 1;
    });
    for (let i = 0; i < ACTIVITY_LIMIT + 5; i++) log.add(`line ${i}`);
    stop();
    log.add("unheard");

    const entries = log.entries();
    expect(entries).toHaveLength(ACTIVITY_LIMIT);
    expect(entries[0]).toEqual({ at: "2026-10-18T08:30:00.000Z", text: "line 6" });
    expect(entries.at(-1)?.text).toBe("unheard");
    expect(changes).toBe(ACTIVITY_LIMIT + 5);
  });

  it("keeps each line's kind and resume command", () => {
    const log = createActivityLog(() => new Date("2026-10-18T08:30:00.000Z"));
    log.add("walk-in finished", { kind: "done", resume: "claude --resume s1" });
    expect(log.entries()).toEqual([
      {
        at: "2026-10-18T08:30:00.000Z",
        text: "walk-in finished",
        kind: "done",
        resume: "claude --resume s1",
      },
    ]);
  });

  it("shortens very long lines", () => {
    const log = createActivityLog();
    log.add("x".repeat(2000));
    expect(log.entries()[0]?.text).toHaveLength(500);
  });
});

describe("console activity", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("sends the activity list on connect and after every change", async () => {
    t.server.activity.add("someone came in (seen by Kitchen phone)");
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
    });
    const messages = messageQueue(socket);
    const first = await messages.next<{ entries: { text: string }[] }>(ofType("activity"));
    expect(first.entries.map((entry) => entry.text)).toEqual([
      "someone came in (seen by Kitchen phone)",
    ]);

    t.server.activity.add('Varys: "Welcome back."');
    const second = await messages.next<{ entries: { text: string }[] }>(ofType("activity"));
    expect(second.entries.map((entry) => entry.text)).toEqual([
      "someone came in (seen by Kitchen phone)",
      'Varys: "Welcome back."',
    ]);
    socket.close();
  });

  it("sends token use on connect and after every run", async () => {
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
    });
    const messages = messageQueue(socket);
    type Usage = { days: { agents: { agent: string; runs: number }[] }[] };
    expect((await messages.next<Usage>(ofType("usage"))).days).toEqual([]);

    t.server.usage.record("claude-code", { inputTokens: 5, cachedTokens: 0, outputTokens: 2 });
    const next = await messages.next<Usage>(ofType("usage"));
    expect(next.days[0]?.agents).toEqual([
      { agent: "claude-code", runs: 1, inputTokens: 5, cachedTokens: 0, outputTokens: 2 },
    ]);
    socket.close();
  });

  it("lists paired devices for the rest of Varys", () => {
    expect(t.server.devices.list()).toEqual([]);
    const stop = t.server.devices.onChange(() => {});
    stop();
  });
});
