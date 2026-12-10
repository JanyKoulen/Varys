import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createCodexAgent } from "../../src/agents/codex.js";
import {
  addedPrompt,
  compactFocus,
  createVoiceDelegate,
  isVoiceRun,
  rememberPrompt,
} from "../../src/agents/voice-delegate.js";
import type {
  AgentReply,
  AgentRequest,
  AgentSessionOptions,
  AgentTurn,
} from "../../src/core/providers.js";
import { createDayBook, type DayBook, type SavedDay } from "../../src/memory/day-session.js";
import { createRecentEvents } from "../../src/memory/recent-events.js";
import { fakeAgent } from "../fakes.js";

/** Lets pending replies and the steps after them run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Agent processes that answer only when the test says, one turn at a time, as the real ones do.
 * Closing one ends what it was working on as cancelled, as the real ones do too.
 */
function heldAgent(options: { steer?: boolean } = {}) {
  const opened: AgentSessionOptions[] = [];
  const closed: number[] = [];
  /** Turns sent and not answered yet, oldest first. */
  const waiting: { session: number; prompt: string; answer: (reply: AgentReply) => void }[] = [];
  const steered: string[] = [];
  const take = (session: number) => {
    const index = waiting.findIndex((turn) => turn.session === session);
    return index === -1 ? undefined : waiting.splice(index, 1)[0];
  };
  const agent = {
    ...fakeAgent({ ok: true, spoken: "Cold." }),
    openSession(sessionOptions: AgentSessionOptions) {
      const index = opened.push(sessionOptions) - 1;
      let alive = true;
      return {
        get alive() {
          return alive;
        },
        send: (turn: AgentTurn) =>
          new Promise<AgentReply>((answer) => {
            waiting.push({ session: index, prompt: turn.prompt, answer });
          }),
        ...(options.steer === true
          ? {
              steer(prompt: string) {
                if (!alive || !waiting.some((turn) => turn.session === index)) return false;
                steered.push(prompt);
                return true;
              },
            }
          : {}),
        async close() {
          alive = false;
          closed.push(index);
          for (let turn = take(index); turn !== undefined; turn = take(index)) {
            turn.answer({ ok: false, spoken: "", error: "cancelled" });
          }
        },
      };
    },
  };
  /** Answers the oldest turn waiting in process `session`. */
  const answer = async (session: number, reply: AgentReply) => {
    take(session)?.answer(reply);
    await flush();
  };
  /** What each waiting turn was asked, by the user's words that open its prompt. */
  const asked = () => waiting.map((turn) => turn.prompt.split("\n")[0]);
  return { agent, opened, closed, waiting, steered, answer, asked };
}

describe("delegate", () => {
  it("continues the agent session for follow-ups and starts fresh after a pause", async () => {
    let now = 0;
    let session = 0;
    const agent = fakeAgent(() => ({
      ok: true,
      spoken: "Done.",
      sessionId: `session-${++session}`,
    }));
    const recent = createRecentEvents();
    const delegate = createVoiceDelegate({
      agent,
      tools: [{ kind: "mcp", server: "github" }],
      recent,
      now: () => now,
    });

    expect(await delegate("create an issue about the flaky test")).toBe("Done.");
    now = 5 * 60_000;
    await delegate("and assign it to me");
    now = 30 * 60_000;
    await delegate("what's on my calendar");

    expect(agent.requests.map((request) => request.resumeSessionId)).toEqual([
      undefined,
      "session-1",
      undefined,
    ]);
    expect(agent.requests[0]).toMatchObject({
      persist: true,
      tools: [{ kind: "mcp", server: "github" }],
    });
    expect(agent.requests[0]?.prompt).toContain(
      'The user said to Varys, out loud: "create an issue about the flaky test"',
    );
    expect(agent.requests[0]?.prompt).toContain("do it without asking for a go-ahead yourself");
    expect(recent.entries()).toHaveLength(3);
    // So words it passes on to a session reach it as the user's, and a routine's don't.
    for (const request of agent.requests) expect(isVoiceRun(request.runId)).toBe(true);
    expect(isVoiceRun("3f9a1c2e-routine")).toBe(false);
  });

  it("keeps a warm agent for follow-ups and starts fresh after a pause or reset", async () => {
    let now = 0;
    const opened: AgentSessionOptions[] = [];
    const closed: number[] = [];
    let die = false;
    const agent = {
      ...fakeAgent({ ok: true, spoken: "Cold." }),
      openSession(options: AgentSessionOptions) {
        const index = opened.push(options) - 1;
        let alive = true;
        return {
          get alive() {
            return alive;
          },
          async send() {
            if (die) {
              alive = false;
              return { ok: false, spoken: "", error: "crash" } satisfies AgentReply;
            }
            return {
              ok: true,
              spoken: `Warm ${index}.`,
              sessionId: `session-${index}`,
            } satisfies AgentReply;
          },
          async close() {
            alive = false;
            closed.push(index);
          },
        };
      },
    };
    const delegate = createVoiceDelegate({
      agent,
      tools: [{ kind: "user" }],
      recent: createRecentEvents(),
      now: () => now,
    });

    // Warmed when the conversation opens; the hand-offs reuse it.
    delegate.warm();
    expect(opened).toHaveLength(1);
    expect(await delegate("check mail")).toBe("Warm 0.");
    now = 60_000;
    expect(await delegate("and tomorrow?")).toBe("Warm 0.");
    expect(opened).toHaveLength(1);

    // After a long pause, a fresh conversation.
    now = 30 * 60_000;
    expect(await delegate("what's the weather")).toBe("Warm 1.");
    expect(opened[1]?.resumeSessionId).toBeUndefined();
    expect(closed).toEqual([0]);

    // A warm agent that dies falls back to a normal run that resumes the conversation.
    die = true;
    expect(await delegate("and later?")).toBe("Cold.");
    expect(agent.requests[0]?.resumeSessionId).toBe("session-1");
    die = false;

    await delegate.reset();
    expect(await delegate("hello")).toBe("Warm 2.");
    expect(opened[2]?.resumeSessionId).toBeUndefined();
  });

  it("keeps a warm agent nobody has used when the conversation starts fresh", async () => {
    let now = 0;
    const opened: AgentSessionOptions[] = [];
    const closed: number[] = [];
    const agent = {
      ...fakeAgent({ ok: true, spoken: "Cold." }),
      openSession(options: AgentSessionOptions) {
        const index = opened.push(options) - 1;
        let alive = true;
        return {
          get alive() {
            return alive;
          },
          async send() {
            return {
              ok: true,
              spoken: `Warm ${index}.`,
              sessionId: `session-${index}`,
            } satisfies AgentReply;
          },
          async close() {
            alive = false;
            closed.push(index);
          },
        };
      },
    };
    const delegate = createVoiceDelegate({
      agent,
      tools: [{ kind: "user" }],
      recent: createRecentEvents(),
      now: () => now,
    });

    // Started as the conversation opened; the first request is a fresh task.
    delegate.warm();
    await delegate.reset();
    expect(closed).toEqual([]);
    expect(await delegate("build the menu")).toBe("Warm 0.");
    expect(opened).toHaveLength(1);

    // Once used, it knows the old task: a fresh one gets a new agent.
    await delegate.reset();
    expect(closed).toEqual([0]);

    // One opened to carry on an old session isn't kept either.
    now = 60_000;
    await delegate.continueFrom("session-old");
    delegate.warm();
    expect(opened[1]?.resumeSessionId).toBe("session-old");
    await delegate.reset();
    expect(closed).toEqual([0, 1]);
    expect(await delegate("hello")).toBe("Warm 2.");
    expect(opened[2]?.resumeSessionId).toBeUndefined();
  });

  it("adds words to the request the warm agent is working on, and says what it reports by itself", async () => {
    const steered: string[] = [];
    let finish: (reply: AgentReply) => void = () => {};
    let unprompted: ((reply: AgentReply) => void) | undefined;
    const agent = {
      ...fakeAgent({ ok: true, spoken: "Cold." }),
      openSession(options: AgentSessionOptions) {
        unprompted = options.onUnprompted;
        return {
          alive: true,
          send: () =>
            new Promise<AgentReply>((resolve) => {
              finish = resolve;
            }),
          steer(prompt: string) {
            steered.push(prompt);
            return true;
          },
          async close() {},
        };
      },
    };
    const said: string[] = [];
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      onUnprompted: (spoken) => said.push(spoken),
    });
    // Nothing is being worked on yet.
    delegate.warm();
    expect(delegate.steer("and the other one")).toBe(false);

    const answer = delegate("open X");
    await Promise.resolve();
    await Promise.resolve();
    expect(delegate.steer("scroll a bit more")).toBe(true);
    expect(steered[0]).toContain('the user added, out loud: "scroll a bit more"');
    finish({ ok: true, spoken: "Scrolled." });
    expect(await answer).toBe("Scrolled.");
    expect(delegate.steer("too late")).toBe(false);

    unprompted?.({ ok: true, spoken: "The upload finished." });
    unprompted?.({ ok: true, spoken: "" });
    expect(said).toEqual(["The upload finished."]);
  });

  it("lets a request that comes before the first reply wait its turn, and stops nothing", async () => {
    const held = heldAgent();
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
    });
    // The very first request of a session: it has no session id until it answers.
    const first = delegate("explain the quality setting");
    await flush();
    const second = delegate("and what does it cost");
    await flush();
    expect(held.opened).toHaveLength(1);
    expect(held.closed).toEqual([]);
    expect(held.asked()).toEqual(["explain the quality setting", "and what does it cost"]);

    await held.answer(0, { ok: true, spoken: "It sets the detail.", sessionId: "s-1" });
    expect(await first).toBe("It sets the detail.");
    await held.answer(0, { ok: true, spoken: "It's free.", sessionId: "s-1" });
    expect(await second).toBe("It's free.");
    expect(held.closed).toEqual([]);
    expect(delegate.sessionId()).toBe("s-1");
  });

  it("adds a request that comes before the first reply to it, when the agent can take it", async () => {
    const held = heldAgent({ steer: true });
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
    });
    const first = delegate("explain the quality setting");
    await flush();
    let joinedDone = false;
    const joined = delegate("and explain more about it").then((spoken) => {
      joinedDone = true;
      return spoken;
    });
    await flush();
    expect(held.steered).toEqual([addedPrompt("and explain more about it")]);
    expect(held.asked()).toEqual(["explain the quality setting"]);
    // It is done when the answer that covers it is.
    expect(joinedDone).toBe(false);

    await held.answer(0, { ok: true, spoken: "It sets the detail, and more.", sessionId: "s-1" });
    expect(await first).toBe("It sets the detail, and more.");
    // That answer is said once, by whoever asked first.
    expect(await joined).toBe("");
    expect(held.opened).toHaveLength(1);
    expect(held.closed).toEqual([]);
  });

  it("adds words to a request that runs past the idle wait, rather than opening another agent", async () => {
    const held = heldAgent({ steer: true });
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
      keepWarmMs: 30,
    });
    // Started when the conversation opened, a while before the user spoke.
    delegate.warm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const first = delegate("refactor the parser");
    // The request is still running when the idle wait is up.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const joined = delegate("and add tests");
    await flush();
    expect(held.steered).toEqual([addedPrompt("and add tests")]);
    expect(held.opened).toHaveLength(1);
    expect(held.closed).toEqual([]);

    await held.answer(0, { ok: true, spoken: "Refactored and tested.", sessionId: "s-1" });
    expect(await first).toBe("Refactored and tested.");
    expect(await joined).toBe("");
    // Idle once it answered: closed after the usual wait.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(held.closed).toEqual([0]);
  });

  it("asks again on its own when the agent died before it got to the added words", async () => {
    const held = heldAgent({ steer: true });
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
    });
    const first = delegate("explain the quality setting");
    await flush();
    const joined = delegate("and explain more about it");
    await flush();
    await held.answer(0, { ok: false, spoken: "", error: "crash" });
    // The first runs again the usual way; the added words get a turn of their own.
    expect(await first).toBe("Cold.");
    expect(held.asked()).toEqual(["and explain more about it"]);
    await held.answer(1, { ok: true, spoken: "More about it.", sessionId: "s-2" });
    expect(await joined).toBe("More about it.");
  });

  it("leaves the request it was working on to finish when the conversation starts fresh", async () => {
    const held = heldAgent();
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
    });
    const first = delegate("build the menu");
    await flush();
    await delegate.reset();
    expect(held.closed).toEqual([]);

    const second = delegate("what's the weather");
    await flush();
    expect(held.opened).toHaveLength(2);
    expect(held.opened[1]?.resumeSessionId).toBeUndefined();
    await held.answer(1, { ok: true, spoken: "Sunny.", sessionId: "s-new" });
    expect(await second).toBe("Sunny.");

    // The old request is still answered, and its agent closes after it.
    await held.answer(0, { ok: true, spoken: "The menu is built.", sessionId: "s-old" });
    expect(await first).toBe("The menu is built.");
    expect(held.closed).toEqual([0]);
    // The conversation stays in the new session.
    expect(delegate.sessionId()).toBe("s-new");
  });

  it("doesn't add words to the look back at a conversation, whose answer nobody hears", async () => {
    const held = heldAgent({ steer: true });
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
    });
    const call = delegate("call my sister");
    await flush();
    await held.answer(0, { ok: true, spoken: "Calling Sam.", sessionId: "s-1" });
    await call;

    const remembered = delegate.remember();
    await flush();
    expect(delegate.steer("hello")).toBe(false);
    const next = delegate("what time is it in Tokyo");
    await flush();
    expect(held.steered).toEqual([]);
    expect(held.waiting).toHaveLength(2);
    await held.answer(0, { ok: false, spoken: "", sessionId: "s-1" });
    await remembered;
    await held.answer(0, { ok: true, spoken: "It's 7 in the morning.", sessionId: "s-1" });
    expect(await next).toBe("It's 7 in the morning.");
  });

  it("says nothing for a request that was stopped", async () => {
    const delegate = createVoiceDelegate({
      agent: fakeAgent({ ok: false, spoken: "", error: "cancelled" }),
      tools: [],
      recent: createRecentEvents(),
    });
    expect(await delegate("open a pull request")).toBe("");
  });

  it("passes the answer on as it is written, and doesn't run again once part of it was said", async () => {
    let crash = false;
    const agent = {
      ...fakeAgent({ ok: true, spoken: "Cold." }),
      openSession() {
        return {
          alive: true,
          async send(turn: AgentTurn) {
            turn.onText?.("Two new ");
            turn.onText?.("emails.");
            if (crash) return { ok: false, spoken: "", error: "crash" } satisfies AgentReply;
            return { ok: true, spoken: "Two new emails." } satisfies AgentReply;
          },
          async close() {},
        };
      },
    };
    const delegate = createVoiceDelegate({ agent, tools: [], recent: createRecentEvents() });
    const pieces: string[] = [];
    expect(await delegate("check mail", (text) => pieces.push(text))).toBe("Two new emails.");
    expect(pieces).toEqual(["Two new ", "emails."]);

    crash = true;
    await delegate("and again", () => {});
    expect(agent.requests).toHaveLength(0);
  });

  it("gives a follow-up the words, a reminder and only what is new, not all the rules again", async () => {
    let now = 0;
    const agent = fakeAgent({ ok: true, spoken: "Playing it.", sessionId: "session-1" });
    const recent = createRecentEvents({ now: () => new Date(now) });
    const delegate = createVoiceDelegate({ agent, tools: [], recent, now: () => now });
    recent.recordSpoken("Welcome back.");
    now = 1000;
    await delegate("play One of the Girls");
    now = 2000;
    recent.recordSpoken("Okay.");
    now = 3000;
    await delegate("turn it up");

    const [first, second] = agent.requests.map((request) => request.prompt);
    expect(first).toContain("do it without asking for a go-ahead yourself");
    expect(first).toContain('Varys said "Welcome back."');
    expect(second).toContain('The user said to Varys, out loud: "turn it up"');
    expect(second).toContain("Same rules as earlier in this conversation");
    expect(second).not.toContain("do it without asking for a go-ahead yourself");
    // Only what came after the last answer: not the greeting, nor the answer itself.
    expect(second).toContain('Varys said "Okay."');
    expect(second).not.toContain("Welcome back.");
    expect(second).not.toContain("Playing it.");
    expect((second?.length ?? 0) * 2).toBeLessThan(first?.length ?? 0);
  });

  it("gives the full rules again now and then, and to a session that never had them", async () => {
    let now = 0;
    let id = "session-1";
    const agent = fakeAgent(() => ({ ok: true, spoken: "Done.", sessionId: id }));
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      now: () => now,
    });
    for (let turn = 0; turn < 10; turn += 1) {
      now += 1000;
      await delegate(`request ${turn}`);
    }
    const full = agent.requests.map((request) =>
      request.prompt.includes("do it without asking for a go-ahead yourself"),
    );
    expect(full).toEqual([true, false, false, false, false, false, false, false, false, true]);

    // The conversation moves to another session, which hasn't seen the rules.
    await delegate.continueFrom("session-2");
    id = "session-2";
    now += 1000;
    await delegate("what did my agent say");
    expect(agent.requests.at(-1)?.prompt).toContain("do it without asking for a go-ahead yourself");
  });

  it("loads the profile when a session starts, and again only once it changed elsewhere", async () => {
    let now = 0;
    let profile = "- Works on Varys";
    const agent = fakeAgent((request) => {
      // The look back at the conversation writes the profile itself.
      if (request.prompt === rememberPrompt) profile += "\n- Has a sister, Sam";
      return { ok: true, spoken: "Done.", sessionId: "session-1" };
    });
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      profile: async () => profile,
      now: () => now,
    });
    await delegate("what am I working on");
    now = 60_000;
    await delegate("and after that?");
    expect(agent.requests[0]?.prompt).toContain("<profile>\n- Works on Varys\n</profile>");
    expect(agent.requests[1]?.prompt).not.toContain("<profile>");

    // What the session wrote itself, it already knows.
    await delegate.remember();
    now = 120_000;
    await delegate("and my sister?");
    expect(agent.requests.at(-1)?.prompt).not.toContain("<profile>");

    // Edited by hand meanwhile: the session hasn't seen that.
    profile += "\n- Lives in Lisbon";
    now = 180_000;
    await delegate("where do I live?");
    expect(agent.requests.at(-1)?.prompt).toContain("- Lives in Lisbon");
  });

  it("speaks a short line when the agent fails", async () => {
    const delegate = createVoiceDelegate({
      agent: fakeAgent({ ok: false, spoken: "", error: "rate_limit" }, "codex"),
      tools: [],
      recent: createRecentEvents(),
    });
    expect(await delegate("anything")).toBe(
      "Sorry, Codex has hit its usage limit; it works again once the limit resets.",
    );
  });

  it("says once that the agent turned its model down, and doesn't run it again", async () => {
    const codex = createCodexAgent({
      cwd: tmpdir(),
      command: process.execPath,
      commandArgs: [
        fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url)),
      ],
      model: "gpt-6-luna",
      killGraceMs: 200,
    });
    // A run the usual way would ask for the same model, and be turned down the same way.
    const runs: AgentRequest[] = [];
    const agent = {
      ...codex,
      async run(request: AgentRequest): Promise<AgentReply> {
        runs.push(request);
        return { ok: false, spoken: "", error: "crash" };
      },
    };
    const delegate = createVoiceDelegate({ agent, tools: [], recent: createRecentEvents() });
    try {
      const said = await delegate("use the unknown model");
      expect(runs).toEqual([]);
      expect(said).toBe(
        "Sorry, Codex doesn't accept the model gpt-6-luna; pick another model in its settings.",
      );
    } finally {
      await delegate.close();
    }
  });

  it("asks the agent to keep what it learned once a conversation ends, and says nothing", async () => {
    const prompts: string[] = [];
    const asked: (boolean | undefined)[] = [];
    const delegate = createVoiceDelegate({
      agent: fakeAgent((request) => {
        prompts.push(request.prompt);
        asked.push(request.asked);
        return { ok: true, spoken: "Calling Sam Lee.", sessionId: "s-1" };
      }),
      tools: [],
      recent: createRecentEvents(),
    });
    await delegate.remember();
    expect(prompts).toEqual([]);
    await delegate("call my sister");
    await delegate.remember();
    await delegate.remember();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(rememberPrompt);
    // The user asked for the first; the look back is Varys's own, so it can be held back.
    expect(asked).toEqual([true, false]);
  });

  it("records the whole prompt and answer of each hand-off", async () => {
    let clock = 0;
    const records: string[] = [];
    const delegate = createVoiceDelegate({
      agent: fakeAgent(() => {
        clock = 4200;
        return { ok: true, spoken: "Two new messages.", sessionId: "s-1" };
      }),
      tools: [],
      recent: createRecentEvents(),
      now: () => clock,
      record: (text) => records.push(text),
    });
    await delegate("check my LinkedIn");
    expect(records[0]).toMatch(/^asked fake\n {4}/);
    expect(records[0]).toContain("check my LinkedIn");
    expect(records[1]).toBe("fake answered after 4.2s\n    Two new messages.\n    session: s-1");
  });

  it("times the agent from the hand-off when tracing", async () => {
    let clock = 0;
    const lines: string[] = [];
    const delegate = createVoiceDelegate({
      agent: fakeAgent((request) => {
        clock = 3000;
        request.onProgress?.({ type: "started" });
        clock = 8000;
        request.onProgress?.({ type: "tool", name: "Bash" });
        request.onProgress?.({ type: "tool", name: "Read" });
        return { ok: true, spoken: "Done." };
      }),
      tools: [],
      recent: createRecentEvents(),
      now: () => clock,
      trace: (line) => lines.push(line),
    });
    await delegate("anything");
    expect(lines).toEqual([
      "agent +3.0s started",
      "agent +8.0s first tool Bash",
      "agent +8.0s tool Read",
    ]);
  });
});

/** A day book kept in memory, with the real days: each starts at 4 in the morning. */
function memoryBook(saved?: SavedDay) {
  const days = createDayBook({ file: join(tmpdir(), "varys-never-written.json") });
  let current = saved;
  const writes: SavedDay[] = [];
  const book: DayBook = {
    dayOf: (at) => days.dayOf(at),
    endOf: (at) => days.endOf(at),
    saved: () => current,
    save(day) {
      current = day;
      writes.push(day);
    },
  };
  return { book, writes, current: () => current };
}

/** Local time on 11 November 2026, or a later day. */
const clock = (hour: number, minute = 0, day = 11) =>
  new Date(2026, 10, day, hour, minute).getTime();

/**
 * Agent processes that answer at once, hold a growing session, and can shorten it. `shorten`
 * decides how a request to shorten it goes.
 */
function dayAgent(name = "fake") {
  const opened: AgentSessionOptions[] = [];
  const closed: number[] = [];
  const prompts: string[] = [];
  /** Whether the user asked for each turn. */
  const asked: (boolean | undefined)[] = [];
  const focuses: string[] = [];
  const state = {
    tokens: 50_000,
    shorten: async (_signal?: AbortSignal): Promise<boolean> => {
      state.tokens = 5000;
      return true;
    },
  };
  const agent = {
    ...fakeAgent({ ok: true, spoken: "Cold." }, name),
    openSession(options: AgentSessionOptions) {
      const index = opened.push(options) - 1;
      let alive = true;
      return {
        get alive() {
          return alive;
        },
        async send(turn: AgentTurn) {
          prompts.push(turn.prompt);
          asked.push(turn.asked);
          state.tokens += 10_000;
          return {
            ok: true,
            spoken: "Done.",
            sessionId: options.resumeSessionId ?? `day-${index}`,
            contextTokens: state.tokens,
          } satisfies AgentReply;
        },
        async compact(focus: string, signal?: AbortSignal) {
          focuses.push(focus);
          return state.shorten(signal);
        },
        async close() {
          alive = false;
          closed.push(index);
        },
      };
    },
  };
  return { agent, opened, closed, prompts, asked, focuses, state };
}

const fullRulesMark = "do it without asking for a go-ahead yourself";

describe("delegate, one conversation a day", () => {
  it("keeps one session all day, however long the pauses, and starts a new one the next day", async () => {
    let now = clock(9);
    let sessions = 0;
    const agent = fakeAgent((request) => ({
      ok: true,
      spoken: "Done.",
      sessionId: request.resumeSessionId ?? `session-${++sessions}`,
    }));
    const { book, current } = memoryBook();
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      now: () => now,
    });

    await delegate("play some music");
    now = clock(13, 30);
    await delegate("check my mail");
    now = clock(23, 30);
    await delegate("what's on tomorrow?");
    // Past midnight is still the same day, until the morning.
    now = clock(3, 30, 12);
    await delegate("set an alarm");
    now = clock(9, 0, 12);
    await delegate("good morning");

    expect(agent.requests.map((request) => request.resumeSessionId)).toEqual([
      undefined,
      "session-1",
      "session-1",
      "session-1",
      undefined,
    ]);
    const full = agent.requests.map((request) => request.prompt.includes(fullRulesMark));
    expect(full).toEqual([true, false, false, false, true]);
    expect(delegate.sessionId()).toBe("session-2");
    expect(current()).toMatchObject({
      day: "2026-11-12",
      agent: "fake",
      sessionId: "session-2",
      briefTurns: 0,
    });
  });

  it("carries on today's conversation after a restart, without the rules and profile again", async () => {
    let now = clock(9);
    const agent = fakeAgent((request) => ({
      ok: true,
      spoken: "Done.",
      sessionId: request.resumeSessionId ?? "session-1",
    }));
    const { book } = memoryBook();
    const parts = {
      agent,
      tools: [],
      profile: async () => "- Works on Varys",
      day: book,
      now: () => now,
    };
    await createVoiceDelegate({ ...parts, recent: createRecentEvents() })("play some music");

    // Varys restarts in the afternoon.
    now = clock(15);
    const restarted = createVoiceDelegate({ ...parts, recent: createRecentEvents() });
    expect(restarted.sessionId()).toBe("session-1");
    await restarted("turn it down");
    const prompt = agent.requests[1]?.prompt ?? "";
    expect(agent.requests[1]?.resumeSessionId).toBe("session-1");
    expect(prompt).toContain("Same rules as earlier");
    expect(prompt).not.toContain(fullRulesMark);
    expect(prompt).not.toContain("<profile>");

    // Another agent's session, or yesterday's, isn't carried on.
    const codex = fakeAgent({ ok: true, spoken: "Done.", sessionId: "thread-1" }, "codex");
    await createVoiceDelegate({ ...parts, agent: codex, recent: createRecentEvents() })("hello");
    expect(codex.requests[0]?.resumeSessionId).toBeUndefined();
    now = clock(9, 0, 12);
    const tomorrow = createVoiceDelegate({ ...parts, recent: createRecentEvents() });
    expect(tomorrow.sessionId()).toBeUndefined();
  });

  it("stops every agent it keeps running when Varys stops, even one still answering", async () => {
    const held = heldAgent();
    const delegate = createVoiceDelegate({
      agent: held.agent,
      tools: [],
      recent: createRecentEvents(),
    });
    delegate.warm();
    const answering = delegate("what's the weather");
    await flush();
    // A fresh start while it answers: that process finishes its turn, and another is warmed.
    await delegate.reset();
    delegate.warm();
    expect(held.opened).toHaveLength(2);
    expect(held.closed).toEqual([]);

    await delegate.close();
    expect(held.closed.sort()).toEqual([0, 1]);
    await answering;
    // Nothing starts again after Varys has stopped.
    delegate.warm();
    expect(held.opened).toHaveLength(2);
  });

  it("stops a run of an agent it can't keep warm when Varys stops", async () => {
    // An agent run once per request, such as any command: it stops only when told to.
    const runs: AbortSignal[] = [];
    const agent = {
      ...fakeAgent(),
      run: (_request: unknown, signal?: AbortSignal) =>
        new Promise<AgentReply>((answer) => {
          if (signal === undefined) return;
          runs.push(signal);
          const stop = () => answer({ ok: false, spoken: "", error: "cancelled" });
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop);
        }),
    };
    const delegate = createVoiceDelegate({ agent, tools: [], recent: createRecentEvents() });
    // Asked with a signal nobody aborts, as a project's task that is answered later is.
    const answering = delegate("refactor the parser", undefined, new AbortController().signal);
    await flush();
    expect(runs).toHaveLength(1);

    await delegate.close();
    expect(runs[0]?.aborted).toBe(true);
    await answering;
    // Nothing starts after Varys has stopped.
    await delegate("and the tests");
    expect(runs.every((run) => run.aborted)).toBe(true);
  });

  it("lets go of today's chat on request, unless it is answering there", async () => {
    const { agent, opened, closed } = dayAgent();
    const { book } = memoryBook();
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      now: () => clock(9),
    });
    await delegate("play some music");
    expect(await delegate.letGo()).toBe(true);
    expect(closed).toEqual([0]);
    // Nothing kept warm: nothing to close.
    expect(await delegate.letGo()).toBe(true);
    // The next request carries the day on as usual.
    await delegate("turn it down");
    expect(opened[1]?.resumeSessionId).toBe("day-0");

    // While it answers, it keeps the chat.
    let finish: () => void = () => {};
    const answering = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const slow = dayAgent();
    const send = slow.agent.openSession;
    slow.agent.openSession = (options: AgentSessionOptions) => {
      const live = send(options);
      return {
        ...live,
        get alive() {
          return live.alive;
        },
        send: async (turn: AgentTurn) => {
          await answering;
          return live.send(turn);
        },
      };
    };
    const busy = createVoiceDelegate({
      agent: slow.agent,
      tools: [],
      recent: createRecentEvents(),
      day: memoryBook().book,
      now: () => clock(9),
    });
    const reply = busy("what's on today");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await busy.letGo()).toBe(false);
    expect(slow.closed).toEqual([]);
    finish();
    await reply;
  });

  it("carries today's conversation on in a copy once the user moved it into the desktop app", async () => {
    let now = clock(9);
    const agent = fakeAgent((request) => ({
      ok: true,
      spoken: "Done.",
      sessionId:
        request.forkSession === true ? "session-copy" : (request.resumeSessionId ?? "session-1"),
    }));
    const { book, current } = memoryBook();
    const parts = { agent, tools: [], day: book, now: () => now };
    const delegate = createVoiceDelegate({ ...parts, recent: createRecentEvents() });
    await delegate("play some music");
    // The user runs `varys today`: the desktop app runs that chat from now on.
    const saved = current();
    if (saved === undefined) throw new Error("not saved");
    book.save({ ...saved, handedOver: true });
    now = clock(10);
    await delegate("turn it down");
    expect(agent.requests[1]).toMatchObject({ resumeSessionId: "session-1", forkSession: true });
    // The copy is today's conversation now, and goes on as usual.
    expect(current()).toMatchObject({ sessionId: "session-copy" });
    expect(current()?.handedOver).toBeUndefined();
    await delegate("and the lights");
    expect(agent.requests[2]?.resumeSessionId).toBe("session-copy");
    expect(agent.requests[2]?.forkSession).toBeUndefined();
  });

  it("starts today's session ahead, and doesn't give yesterday's to a new day", async () => {
    let now = clock(9);
    const { agent, opened, closed } = dayAgent();
    const { book } = memoryBook({ day: "2026-11-11", agent: "fake", sessionId: "day-old" });
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      now: () => now,
    });
    // Warmed as Varys starts: it already holds the day so far.
    delegate.warm();
    expect(opened[0]?.resumeSessionId).toBe("day-old");
    now = clock(11);
    await delegate("what did I ask this morning?");
    expect(opened).toHaveLength(1);

    // The next morning's first request gets a new session, not the warm one with yesterday.
    now = clock(9, 0, 12);
    delegate.warm();
    expect(closed).toEqual([0]);
    expect(opened[1]?.resumeSessionId).toBeUndefined();
  });

  it("lists today's session with the user's chats, named for the day, and keeps it running", async () => {
    let now = clock(9);
    const { agent, opened, closed } = dayAgent();
    const { book, current } = memoryBook();
    const shownAs: string[] = [];
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      keepWarmMs: 20,
      onShown: (shown, name) => shownAs.push(shown.ok ? `${name} at ${shown.url}` : shown.reason),
      now: () => now,
    });
    delegate.warm();
    const show = opened[0]?.show;
    expect(show).toMatchObject({ name: "Varys, Wednesday Nov 11" });
    expect(show?.rejoin).toBeUndefined();
    const url = "https://claude.ai/code/session_r1";
    show?.onShown?.({ ok: true, id: "session_r1", url });
    expect(shownAs).toEqual([`Varys, Wednesday Nov 11 at ${url}`]);

    now = clock(10);
    await delegate("play some music");
    expect(current()).toMatchObject({
      sessionId: "day-0",
      shown: { id: "session_r1", url, name: "Varys, Wednesday Nov 11" },
    });
    // The user may type in it any time today: it isn't closed after the usual wait.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(closed).toEqual([]);
  });

  it("closes a warm session that doesn't show after the usual wait", async () => {
    const { agent, opened, closed } = dayAgent();
    const { book } = memoryBook();
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      keepWarmMs: 20,
      onShown: () => {},
      now: () => clock(9),
    });
    delegate.warm();
    opened[0]?.show?.onShown?.({ ok: false, reason: "Remote Control requires a subscription" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(closed).toEqual([0]);
  });

  it("brings back the same entry after a restart, and a new one the next day", async () => {
    let now = clock(15);
    const { agent, opened } = dayAgent();
    const shown = { id: "session_r1", url: "https://claude.ai/code/session_r1", name: "x" };
    const { book } = memoryBook({ day: "2026-11-11", agent: "fake", sessionId: "day-9", shown });
    const parts = { agent, tools: [], day: book, onShown: () => {}, now: () => now };
    createVoiceDelegate({ ...parts, recent: createRecentEvents() }).warm();
    expect(opened[0]?.show).toMatchObject({
      name: "Varys, Wednesday Nov 11",
      rejoin: "session_r1",
    });

    now = clock(9, 0, 12);
    createVoiceDelegate({ ...parts, recent: createRecentEvents() }).warm();
    expect(opened[1]?.show).toMatchObject({ name: "Varys, Thursday Nov 12" });
    expect(opened[1]?.show?.rejoin).toBeUndefined();
  });

  it("says nothing for what the user typed in today's chat, and lists only its own session", async () => {
    const { agent, opened } = dayAgent();
    const { book } = memoryBook();
    const said: string[] = [];
    const typed: string[] = [];
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      onShown: () => {},
      onUnprompted: (spoken) => said.push(spoken),
      onTyped: (words, reply) => typed.push(`${words} -> ${reply.spoken}`),
      now: () => clock(9),
    });
    delegate.warm();
    opened[0]?.onUnprompted?.({ ok: true, spoken: "Lunch at noon." }, "what's on today?");
    opened[0]?.onUnprompted?.({ ok: true, spoken: "The build is done." });
    expect(typed).toEqual(["what's on today? -> Lunch at noon."]);
    expect(said).toEqual(["The build is done."]);

    // Carried on in the user's own chat: that one is theirs, and Varys doesn't list it.
    await delegate.continueFrom("their-chat");
    await delegate("and the other one?");
    expect(opened.at(-1)?.resumeSessionId).toBe("their-chat");
    expect(opened.at(-1)?.show).toBeUndefined();
  });

  it("shortens a big day's session once a conversation ends, then gives it the rules again", async () => {
    const now = clock(9);
    const { agent, prompts, asked, focuses, state } = dayAgent();
    const { book, current } = memoryBook();
    const records: string[] = [];
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      profile: async () => "- Works on Varys",
      day: book,
      record: (text) => records.push(text),
      now: () => now,
    });
    await delegate("play some music");
    expect(state.tokens).toBe(60_000);
    // The look back at the conversation brings it over the limit.
    await delegate.remember();
    // The user asked for the first turn; the look back is Varys's own.
    expect(asked).toEqual([true, false]);
    expect(focuses).toEqual([compactFocus]);
    expect(records.some((line) => line.includes("shortened today's session"))).toBe(true);
    expect(current()?.briefTurns).toBeUndefined();

    await delegate("what's next?");
    expect(prompts.at(-1)).toContain(fullRulesMark);
    expect(prompts.at(-1)).toContain("<profile>");
    // Small again: nothing more to shorten.
    await delegate.remember();
    expect(focuses).toHaveLength(1);
  });

  it("stops shortening when the user talks, and leaves a session it can't shorten alone", async () => {
    const now = clock(9);
    const { agent, focuses, state } = dayAgent();
    const { book } = memoryBook();
    const delegate = createVoiceDelegate({
      agent,
      tools: [],
      recent: createRecentEvents(),
      day: book,
      now: () => now,
    });
    state.tokens = 70_000;
    await delegate("play some music");
    let stopped = false;
    state.shorten = (signal) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          stopped = true;
          resolve(false);
        });
      });
    const ending = delegate.remember();
    await flush();
    expect(focuses).toHaveLength(1);
    // The name is heard: the session is the user's again.
    delegate.warm();
    await ending;
    expect(stopped).toBe(true);

    // Tried again after the next conversation; an agent that can't is not asked again.
    state.shorten = async () => false;
    await delegate.remember();
    expect(focuses).toHaveLength(2);
    await delegate.remember();
    expect(focuses).toHaveLength(2);
  });

  it("shortens nothing without a day, or below the limit", async () => {
    const { agent, focuses, state } = dayAgent();
    const plain = createVoiceDelegate({ agent, tools: [], recent: createRecentEvents() });
    state.tokens = 200_000;
    await plain("play some music");
    await plain.remember();
    expect(focuses).toEqual([]);

    const small = dayAgent();
    const delegate = createVoiceDelegate({
      agent: small.agent,
      tools: [],
      recent: createRecentEvents(),
      day: memoryBook().book,
      compactAboveTokens: 100_000,
    });
    await delegate("play some music");
    await delegate.remember();
    expect(small.focuses).toEqual([]);
  });
});
