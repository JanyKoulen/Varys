import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
      protocols: t.protocols,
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
      protocols: t.protocols,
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

describe("console live panel", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it("streams what the voice is doing while a console is open", async () => {
    let voice: "ready" | "listening" = "ready";
    t.server.setLive(() => ({ voice, levels: [0, 0.5] }));
    const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
      ca: t.ca,
      origin: t.origin,
      protocols: t.protocols,
    });
    const messages = messageQueue(socket);
    type Live = { live: { voice: string; levels: number[] } };
    expect((await messages.next<Live>(ofType("live"))).live).toEqual({
      voice: "ready",
      levels: [0, 0.5],
    });
    voice = "listening";
    expect((await messages.next<Live>(ofType("live"))).live.voice).toBe("listening");
    socket.close();
  });
});

describe("console live panel, quiet room", () => {
  it("sends the panel to a console that opens while nothing changes", async () => {
    const t = await startTestServer();
    try {
      t.server.setLive(() => ({ voice: "no mic", levels: [0, 0] }));
      const open = async () => {
        const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
          ca: t.ca,
          origin: t.origin,
          protocols: t.protocols,
        });
        const messages = messageQueue(socket);
        type Live = { live: { voice: string } };
        expect((await messages.next<Live>(ofType("live"))).live.voice).toBe("no mic");
        return socket;
      };
      const first = await open();
      const second = await open();
      first.close();
      second.close();
    } finally {
      await t.cleanup();
    }
  });
});

describe("console picture of what Varys sees", () => {
  it("sends the picture only to a console that asked, until it stops", async () => {
    const t = await startTestServer();
    try {
      let taken = 0;
      t.server.setEye(async () => {
        taken += 1;
        return {
          camera: "iPhone",
          image: "data:image/jpeg;base64,AA==",
          faces: [],
          knowsYou: false,
          hears: [],
          at: taken,
        };
      });
      const socket = await openSocket(`wss://localhost:${t.server.port}/ws/console`, {
        ca: t.ca,
        origin: t.origin,
        protocols: t.protocols,
      });
      const messages = messageQueue(socket);
      await messages.next(ofType("usage"));
      expect(taken).toBe(0);
      // The picture is taken again each second on a fake clock, so the seconds pass at once.
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      socket.send(JSON.stringify({ type: "eye", on: true }));
      type Eye = { eye?: { camera: string } };
      expect((await messages.next<Eye>(ofType("eye"))).eye?.camera).toBe("iPhone");
      vi.advanceTimersByTime(1000);
      expect((await messages.next<Eye>(ofType("eye"))).eye?.camera).toBe("iPhone");
      socket.send(JSON.stringify({ type: "eye", on: false }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const after = taken;
      vi.advanceTimersByTime(5000);
      expect(taken).toBe(after);
      socket.close();
    } finally {
      vi.useRealTimers();
      await t.cleanup();
    }
  });
});

describe("activity marks for the day's tape", () => {
  it("keeps when each kind of line happened, beyond the entries", () => {
    let time = Date.parse("2026-10-18T08:00:00.000Z");
    const log = createActivityLog(() => new Date(time));
    log.add("no kind");
    for (let i = 0; i < ACTIVITY_LIMIT + 10; i++) {
      time += 1000;
      log.add(`heard ${i}`, { kind: "heard" });
    }
    expect(log.entries()).toHaveLength(ACTIVITY_LIMIT);
    const marks = log.marks();
    expect(marks).toHaveLength(ACTIVITY_LIMIT + 10);
    expect(marks[0]).toEqual({ at: Date.parse("2026-10-18T08:00:01.000Z"), kind: "heard" });
  });
});
