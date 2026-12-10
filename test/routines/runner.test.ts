import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.js";
import type { VarysEvent } from "../../src/core/events.js";
import type {
  AgentReply,
  AgentRequest,
  AgentSessionOptions,
  AgentTurn,
} from "../../src/core/providers.js";
import { createRecentEvents } from "../../src/memory/recent-events.js";
import type { Routine, Trigger } from "../../src/routines/routine.js";
import { createRoutineRunner, type RoutineRun } from "../../src/routines/runner.js";
import { fakeAgent, fakeFrameSource } from "../fakes.js";

const at = new Date(2026, 9, 18, 8, 30).toISOString();
const entered: VarysEvent = { type: "person_entered", deviceId: "laptop-camera", at };

function routine(name: string, trigger: Trigger, extra: Partial<Routine> = {}): Routine {
  return {
    name,
    trigger,
    instructions: "Welcome me back.",
    tools: [{ kind: "read" }],
    attachFrame: false,
    cooldownMs: 0,
    timeoutMs: 60_000,
    enabled: true,
    ...extra,
  };
}

describe("routine runner", () => {
  let folder: string;
  let runIds: number;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-runner-"));
    runIds = 0;
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  function setup(
    routines: Routine[],
    reply: AgentReply = { ok: true, spoken: "Welcome back, alex." },
    situation?: () => string | undefined,
  ) {
    const seenFrames: string[] = [];
    const agent = fakeAgent(async (request: AgentRequest) => {
      for (const image of request.images ?? []) {
        seenFrames.push(await readFile(image, "utf8"));
      }
      return reply;
    }, "claude-code");
    const recent = createRecentEvents();
    const frames = fakeFrameSource({ "laptop-camera": new TextEncoder().encode("jpeg-bytes") });
    const runs: RoutineRun[] = [];
    const runner = createRoutineRunner({
      routines: () => routines,
      agentFor: (name) => (name === undefined || name === "claude-code" ? agent : undefined),
      recent,
      framesDir: folder,
      frames,
      onRun: (run) => runs.push(run),
      newRunId: () => `run-${++runIds}`,
      ...(situation === undefined ? {} : { situation }),
    });
    return { agent, recent, runner, runs, seenFrames };
  }

  it("tells a routine that the user is already talking with Varys, so it doesn't greet again", async () => {
    let talking = true;
    const { agent, runner } = setup(
      [routine("walk-in", { on: "person_entered" })],
      undefined,
      () => (talking ? "The user is already talking with Varys right now." : undefined),
    );
    await runner.handle(entered);
    talking = false;
    await runner.handle({ ...entered, at: new Date(2026, 9, 18, 9, 30).toISOString() });
    expect(agent.requests[0]?.prompt).toContain("already talking with Varys");
    expect(agent.requests[1]?.prompt).not.toContain("already talking with Varys");
  });

  it("tells a routine whether its agent asks out loud before a send", async () => {
    const { agent, runner } = setup([
      routine("summary", { on: "person_entered" }, { tools: [{ kind: "user" }] }),
    ]);
    await runner.handle(entered);
    expect(agent.requests[0]?.prompt).toContain("Don't do anything hard to undo");
    const asking = { ...agent, asksAloud: true };
    const runner2 = createRoutineRunner({
      routines: () => [routine("summary", { on: "person_entered" }, { tools: [{ kind: "user" }] })],
      agentFor: () => asking,
      recent: createRecentEvents(),
      framesDir: folder,
      frames: fakeFrameSource({}),
      newRunId: () => `run-${++runIds}`,
    });
    await runner2.handle(entered);
    expect(agent.requests[1]?.prompt).toContain("permission check asks the user out loud");
    expect(agent.requests[1]?.prompt).not.toContain("Don't do anything hard to undo");
  });

  it("runs matching routines with their tools and records what was said", async () => {
    const { agent, recent, runner, runs } = setup([
      routine("walk-in", { on: "person_entered" }, { maxTurns: 5 }),
      routine("leave", { on: "person_left" }),
    ]);

    const result = await runner.handle(entered);

    expect(result.map((run) => run.routine.name)).toEqual(["walk-in"]);
    expect(runs).toHaveLength(1);
    expect(result[0]?.spoken).toBe("Welcome back, alex.");
    expect(agent.requests[0]).toMatchObject({
      runId: "run-1",
      tools: [{ kind: "read" }],
      persist: true,
      timeoutMs: 60_000,
      maxTurns: 5,
    });
    expect(agent.requests[0]?.images).toBeUndefined();
    expect(recent.entries().map((entry) => entry.text)).toEqual([
      "someone came in (seen by laptop-camera)",
      'the routine "walk-in" ran, as it does when someone comes in (routines/walk-in.md)',
      'Varys said "Welcome back, alex."',
    ]);
  });

  it("runs a routine it wasn't given once, as often as asked, with a frame from where it happened", async () => {
    const { agent, recent, runner, runs, seenFrames } = setup([]);
    const once = routine(
      "when-person_entered-w1",
      { on: "person_entered" },
      { tools: [{ kind: "user" }], attachFrame: {}, place: "hall" },
    );
    const about = "what Claude asked Varys to do when person_entered happens";

    const run = await runner.runOnce(once, entered, about);
    // With the id the caller gave it, e.g. so a send its wait allows is known by it.
    await runner.runOnce(once, entered, about, "run-given");

    expect(run.spoken).toBe("Welcome back, alex.");
    expect(runs).toHaveLength(2);
    expect(agent.requests[0]?.tools).toEqual([{ kind: "user" }]);
    expect(agent.requests[1]?.runId).toBe("run-given");
    expect(agent.requests[0]?.prompt).toContain("Routine instructions:\nWelcome me back.");
    expect(seenFrames).toEqual(["jpeg-bytes", "jpeg-bytes"]);
    // The event is the bus's to note; the runner notes the run.
    expect(recent.entries().map((entry) => entry.text)).toEqual([
      `${about} ran`,
      'Varys said "Welcome back, alex."',
      `${about} ran`,
      'Varys said "Welcome back, alex."',
    ]);

    await runner.close();
    const late = await runner.runOnce(once, entered, about);
    expect(late.reply).toMatchObject({ ok: false, error: "cancelled" });
    expect(agent.requests).toHaveLength(2);
  });

  it("notes a run started once that failed under the name it was given", async () => {
    const { recent, runner } = setup([], { ok: false, spoken: "", error: "crash", detail: "boom" });
    await runner.runOnce(
      routine("when-doorbell-w2", { on: "event", event: "doorbell" }),
      entered,
      "the doorbell's run",
    );
    expect(recent.entries().map((entry) => entry.text)).toContain(
      "the doorbell's run failed: boom",
    );
  });

  it("attaches a frame for the run and deletes it afterwards", async () => {
    const { agent, runner, seenFrames } = setup([
      routine("look", { on: "person_entered" }, { attachFrame: {} }),
    ]);

    await runner.handle(entered);

    const image = agent.requests[0]?.images?.[0];
    expect(image).toBe(join(folder, "run-1.jpg"));
    expect(seenFrames).toEqual(["jpeg-bytes"]);
    await expect(access(image ?? "")).rejects.toThrow();
  });

  it("uses a custom frame attacher and reports when a run starts", async () => {
    const released: string[] = [];
    const started: string[] = [];
    const agent = fakeAgent({ ok: true, spoken: "" }, "claude-code");
    const runner = createRoutineRunner({
      routines: () => [routine("look", { on: "person_entered" }, { attachFrame: {} })],
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      attachFrame: async (deviceId) => ({
        path: join(folder, `${deviceId}-small.jpg`),
        release: async () => {
          released.push(deviceId);
        },
      }),
      onStart: (startedRoutine, agentName) => started.push(`${startedRoutine.name}:${agentName}`),
    });

    await runner.handle(entered);

    expect(agent.requests[0]?.images).toEqual([join(folder, "laptop-camera-small.jpg")]);
    expect(released).toEqual(["laptop-camera"]);
    expect(started).toEqual(["look:claude-code"]);
  });

  it("runs without a frame when the camera has none", async () => {
    const { agent, runner } = setup([
      routine("look", { on: "person_entered" }, { attachFrame: { deviceId: "other-camera" } }),
    ]);

    await runner.handle(entered);

    expect(agent.requests[0]?.images).toBeUndefined();
    expect(agent.requests[0]?.prompt).toContain("none was available");
  });

  it("takes the frame from its own place for an event that came from nowhere in particular", async () => {
    const agent = fakeAgent({ ok: true, spoken: "A parcel." });
    const runner = createRoutineRunner({
      routines: () => [
        routine(
          "doorbell",
          { on: "event", event: "doorbell" },
          { place: "porch", attachFrame: {} },
        ),
      ],
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      frames: fakeFrameSource({ porch: new TextEncoder().encode("jpeg") }),
    });

    await runner.handle({ type: "custom", name: "doorbell", source: "home-assistant", at });

    expect(agent.requests[0]?.images).toHaveLength(1);
  });

  it("takes the frame from the device that sent the event, else from its place", async () => {
    const agent = fakeAgent({ ok: true, spoken: "Anna is at the door." });
    const pictures: Record<string, string> = { "front-door": "who rang", hall: "the hall" };
    const runner = createRoutineRunner({
      routines: () => [
        routine("doorbell", { on: "event", event: "doorbell_pressed" }, { attachFrame: {} }),
      ],
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      attachFrame: async (deviceId) => {
        const picture = pictures[deviceId];
        if (picture === undefined) throw new Error(`no frame from ${deviceId}`);
        return { path: picture, release: async () => {} };
      },
    });
    const pressed = { type: "custom", name: "doorbell_pressed", source: "Front door", at } as const;
    vi.spyOn(console, "error").mockImplementation(() => {});

    await runner.handle({ ...pressed, device: "front-door", deviceId: "hall" });
    // A button has no picture of its own, so its place's camera shows what happened.
    await runner.handle({ ...pressed, device: "button", deviceId: "hall" });

    expect(agent.requests.map((request) => request.images)).toEqual([["who rang"], ["the hall"]]);
  });

  it("says a frame is missing when nothing tells where to take it from", async () => {
    const { agent, runner } = setup([
      routine("doorbell", { on: "event", event: "doorbell" }, { attachFrame: {} }),
    ]);

    await runner.handle({ type: "custom", name: "doorbell", source: "home-assistant", at });

    expect(agent.requests[0]?.images).toBeUndefined();
    expect(agent.requests[0]?.prompt).toContain("none was available");
  });

  it("doesn't hold one routine back while another for the same event runs", async () => {
    let release: (reply: AgentReply) => void = () => {};
    const agent = fakeAgent(async (request) =>
      request.prompt.includes("check mail")
        ? new Promise<AgentReply>((resolve) => {
            release = resolve;
          })
        : { ok: true, spoken: "Welcome back." },
    );
    const runs: RoutineRun[] = [];
    const runner = createRoutineRunner({
      routines: () => [
        routine("a-mail", { on: "person_entered" }, { instructions: "check mail" }),
        routine("greet", { on: "person_entered" }, { instructions: "greet" }),
      ],
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      onRun: (run) => runs.push(run),
    });

    const handling = runner.handle(entered);
    await vi.waitFor(() => expect(runs.map((run) => run.routine.name)).toEqual(["greet"]));
    release({ ok: true, spoken: "Two new emails." });

    // Still told in the order they matched.
    expect((await handling).map((run) => run.spoken)).toEqual(["Two new emails.", "Welcome back."]);
  });

  it("fires the greeting hook before the agent and passes the model", async () => {
    const order: string[] = [];
    const agent = fakeAgent(async (request: AgentRequest) => {
      order.push("agent");
      expect(request.model).toBe("haiku");
      return { ok: true, spoken: "" };
    }, "claude-code");
    const runner = createRoutineRunner({
      routines: () => [
        routine("walk-in", { on: "person_entered" }, { greeting: "Welcome back", model: "haiku" }),
      ],
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      onFire: (fired) => order.push(fired.greeting ?? ""),
    });

    await runner.handle(entered);
    expect(order).toEqual(["Welcome back", "agent"]);
  });

  it("respects cooldowns", async () => {
    const { agent, runner } = setup([
      routine("walk-in", { on: "person_entered" }, { cooldownMs: 60_000 }),
    ]);
    await runner.handle(entered);
    await runner.handle(entered);
    expect(agent.requests).toHaveLength(1);
  });

  it("runs a routine once at a time and notes, once, a start it turned away", async () => {
    let finish: (reply: AgentReply) => void = () => {};
    const agent = fakeAgent(
      () =>
        new Promise<AgentReply>((resolve) => {
          finish = resolve;
        }),
      "claude-code",
    );
    const recent = createRecentEvents();
    const runner = createRoutineRunner({
      routines: () => [routine("walk-in", { on: "person_entered" })],
      agentFor: () => agent,
      recent,
      framesDir: folder,
      now: () => new Date(2026, 9, 18, 8, 30).getTime(),
    });

    const first = runner.handle(entered);
    await vi.waitFor(() => expect(agent.requests).toHaveLength(1));
    expect(await runner.handle(entered)).toEqual([]);
    expect(await runner.handle(entered)).toEqual([]);
    finish({ ok: true, spoken: "Welcome back." });
    expect((await first).map((run) => run.spoken)).toEqual(["Welcome back."]);
    expect(agent.requests).toHaveLength(1);
    const turnedAway = recent
      .entries()
      .filter((entry) => entry.text.includes("still running"))
      .map((entry) => entry.text);
    expect(turnedAway).toEqual([
      'the routine "walk-in" was still running from 08:30, so it didn\'t start again',
    ]);

    // Once it is done, the next walk-in runs it again.
    const again = runner.handle(entered);
    await vi.waitFor(() => expect(agent.requests).toHaveLength(2));
    finish({ ok: true, spoken: "Hello again." });
    expect((await again).map((run) => run.spoken)).toEqual(["Hello again."]);
  });

  it("stops a routine's agent when Varys stops, and starts no routine after", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const agent = {
      ...fakeAgent({ ok: true, spoken: "" }, "claude-code"),
      run: (_request: AgentRequest, signal?: AbortSignal) =>
        new Promise<AgentReply>((resolve) => {
          signals.push(signal);
          signal?.addEventListener("abort", () =>
            resolve({ ok: false, spoken: "", error: "cancelled" }),
          );
        }),
    };
    const runs: RoutineRun[] = [];
    const runner = createRoutineRunner({
      routines: () => [routine("walk-in", { on: "person_entered" })],
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      onRun: (run) => runs.push(run),
    });

    const handled = runner.handle(entered);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await runner.close();
    expect(signals[0]?.aborted).toBe(true);
    expect(runs.map((run) => run.reply.error)).toEqual(["cancelled"]);
    expect(await handled).toHaveLength(1);

    expect(await runner.handle(entered)).toEqual([]);
    expect(signals).toHaveLength(1);
  });

  it("reports a run that threw as failed and still runs the next routine", async () => {
    const recent = createRecentEvents();
    const runs: RoutineRun[] = [];
    const runner = createRoutineRunner({
      routines: () => [
        routine("broken", { on: "person_entered" }, { instructions: "Break." }),
        routine("walk-in", { on: "person_entered" }),
      ],
      agentFor: () =>
        fakeAgent((request) => {
          if (request.prompt.endsWith("Break.")) throw new Error("spawn claude ENOENT");
          return { ok: true, spoken: "Welcome back." };
        }, "claude-code"),
      recent,
      framesDir: folder,
      onRun: (run) => runs.push(run),
    });

    const result = await runner.handle(entered);
    expect(result.map((run) => [run.routine.name, run.reply.error, run.spoken])).toEqual([
      [
        "broken",
        "crash",
        "Sorry, something went wrong with Claude Code; ask me what just happened to hear more.",
      ],
      ["walk-in", undefined, "Welcome back."],
    ]);
    expect(runs).toHaveLength(2);
    expect(recent.entries().map((entry) => entry.text)).toContain(
      'the routine "broken" failed: spawn claude ENOENT',
    );
    // A routine that threw can run again.
    expect((await runner.handle(entered)).map((run) => run.routine.name)).toEqual([
      "broken",
      "walk-in",
    ]);
  });

  it("turns failures into a short spoken line and stays quiet when there's nothing to say", async () => {
    const failing = setup([routine("walk-in", { on: "person_entered" })], {
      ok: false,
      spoken: "",
      error: "timeout",
    });
    expect((await failing.runner.handle(entered))[0]?.spoken).toBe(
      "Sorry, Claude Code took too long, so I stopped it; try asking for something smaller.",
    );

    expect(failing.recent.entries().at(-1)?.text).toBe('the routine "walk-in" failed: timeout');

    const quiet = setup([routine("walk-in", { on: "person_entered" })], { ok: false, spoken: "" });
    expect((await quiet.runner.handle(entered))[0]?.spoken).toBe("");
    expect(quiet.recent.entries().map((entry) => entry.text)).toEqual([
      "someone came in (seen by laptop-camera)",
      'the routine "walk-in" ran, as it does when someone comes in (routines/walk-in.md)',
      'the routine "walk-in" had nothing to say',
    ]);
  });

  it("says why a step was refused when the agent writes it with ok false", async () => {
    const why = "I couldn't start the music, since the speaker wasn't allowed.";
    const refused = setup([routine("walk-in", { on: "person_entered" })], {
      ok: false,
      spoken: why,
    });
    const [run] = await refused.runner.handle(entered);
    expect(run?.spoken).toBe(why);
    expect(refused.runs.map((each) => each.spoken)).toEqual([why]);
    expect(refused.recent.entries().at(-1)?.text).toBe(`Varys said "${why}"`);
  });

  it("notes why a run failed in the agent's words, and a run that was stopped", async () => {
    const recent = createRecentEvents();
    let reply: AgentReply = { ok: false, spoken: "", error: "rate_limit" };
    const runner = createRoutineRunner({
      routines: () => [routine("walk-in", { on: "person_entered" })],
      agentFor: () => fakeAgent(async () => reply, "claude-code"),
      recent,
      framesDir: folder,
      explainFailure: (failed, agent) => `${agent} said ${failed.error}`,
    });
    await runner.handle(entered);
    reply = { ok: false, spoken: "", error: "cancelled" };
    await runner.handle(entered);
    const notes = recent
      .entries()
      .map((entry) => entry.text)
      .filter((text) => !text.includes("ran, as it does"));
    expect(notes).toEqual([
      "someone came in (seen by laptop-camera)",
      'Varys said "Sorry, Claude Code has hit its usage limit; it works again once the limit resets."',
      'the routine "walk-in" failed: claude-code said rate_limit',
      "someone came in (seen by laptop-camera)",
      'the routine "walk-in" was stopped',
    ]);
  });

  it("says what an agent that failed wants to tell the user", async () => {
    const { runner } = setup([routine("walk-in", { on: "person_entered" })], {
      ok: false,
      spoken: "Sorry, the music never started.",
    });
    expect((await runner.handle(entered))[0]?.spoken).toBe("Sorry, the music never started.");
  });

  it("reports routines that name an unknown agent", async () => {
    const { runner } = setup([routine("walk-in", { on: "person_entered" }, { agent: "hermes" })]);
    const [run] = await runner.handle(entered);
    expect(run?.reply).toMatchObject({ ok: false, error: "unavailable" });
    expect(run?.spoken).toBe(
      "Sorry, I couldn't reach hermes; varys doctor in a terminal shows why.",
    );
  });

  it("handles events from the bus, without logging schedule ticks", async () => {
    const { agent, recent, runner } = setup([
      routine("email", { on: "schedule", schedule: { every: 3_600_000 } }),
    ]);
    const bus = createEventBus();
    const detach = runner.attach(bus);

    bus.publish({ type: "schedule_tick", routine: "email", at });
    await new Promise((resolve) => setTimeout(resolve, 20));
    detach();
    bus.publish({ type: "schedule_tick", routine: "email", at });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(agent.requests).toHaveLength(1);
    expect(recent.entries().map((entry) => entry.text)).toEqual([
      'the routine "email" ran, as it does every hour (routines/email.md)',
      'Varys said "Welcome back, alex."',
    ]);
  });
});

describe("routine runner, getting ready", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "varys-runner-ready-"));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  function setup(routines: Routine[], options: { now?: () => number; readyMs?: number } = {}) {
    let runIds = 0;
    const opened: AgentSessionOptions[] = [];
    const turns: { session: number; turn: AgentTurn; frame?: string }[] = [];
    const closed: number[] = [];
    let die = false;
    const agent = {
      ...fakeAgent({ ok: true, spoken: "Cold." }, "claude-code"),
      openSession(session: AgentSessionOptions) {
        const index = opened.push(session) - 1;
        let alive = true;
        return {
          get alive() {
            return alive;
          },
          async send(turn: AgentTurn) {
            const image = turn.images?.[0];
            turns.push({
              session: index,
              turn,
              ...(image === undefined ? {} : { frame: await readFile(image, "utf8") }),
            });
            if (die) {
              alive = false;
              return { ok: false, spoken: "", error: "crash" } satisfies AgentReply;
            }
            return { ok: true, spoken: `Warm ${index}.` } satisfies AgentReply;
          },
          async close() {
            alive = false;
            closed.push(index);
          },
        };
      },
    };
    const runner = createRoutineRunner({
      routines: () => routines,
      agentFor: () => agent,
      recent: createRecentEvents(),
      framesDir: folder,
      frames: fakeFrameSource({ "laptop-camera": new TextEncoder().encode("jpeg-bytes") }),
      newRunId: () => `run-${++runIds}`,
      ...options,
    });
    return {
      agent,
      runner,
      opened,
      turns,
      closed,
      dies: () => {
        die = true;
      },
    };
  }

  const walkIn = () =>
    routine(
      "walk-in",
      { on: "person_entered" },
      { attachFrame: {}, model: "haiku", maxTurns: 8, cooldownMs: 30 * 60_000 },
    );

  it("starts the agent ahead and runs the next walk-in on it, frame inline", async () => {
    const routines = [walkIn(), routine("leave", { on: "person_left" })];
    const { agent, runner, opened, turns, closed } = setup(routines);

    expect(runner.prepare("person_entered")).toEqual(["walk-in"]);
    expect(opened).toEqual([
      { runId: "run-1", tools: [{ kind: "read" }], model: "haiku", maxTurns: 8 },
    ]);
    // Asking again keeps the same agent.
    expect(runner.prepare("person_entered")).toEqual([]);

    const [run] = await runner.handle(entered);
    expect(run?.spoken).toBe("Warm 0.");
    expect(agent.requests).toEqual([]);
    expect(turns[0]?.turn.prompt).toContain('routine "walk-in" is running');
    expect(turns[0]?.turn.images).toEqual([join(folder, "run-1.jpg")]);
    expect(turns[0]?.frame).toBe("jpeg-bytes");
    // Used once, then closed; the frame is gone too.
    expect(closed).toEqual([0]);
    await expect(access(join(folder, "run-1.jpg"))).rejects.toThrow();
  });

  it("skips routines that are cooling down, and closes an agent nobody used", async () => {
    let now = 0;
    const { runner, opened, closed } = setup([walkIn()], { now: () => now, readyMs: 60_000 });
    await runner.handle(entered);
    now = 60_000;
    expect(runner.prepare("person_entered")).toEqual([]);

    now = 31 * 60_000;
    expect(runner.prepare("person_entered")).toEqual(["walk-in"]);
    expect(opened).toHaveLength(1);
    await runner.close();
    expect(closed).toEqual([0]);
  });

  it("runs the usual way when the routine changed or the ready agent died", async () => {
    const routines = [walkIn()];
    const { agent, runner, opened, closed, dies } = setup(routines);
    runner.prepare("person_entered");
    routines[0] = { ...walkIn(), cooldownMs: 0, model: "sonnet" };
    const [edited] = await runner.handle(entered);
    expect(edited?.spoken).toBe("Cold.");
    expect(agent.requests[0]?.model).toBe("sonnet");
    expect(closed).toEqual([0]);

    runner.prepare("person_entered");
    dies();
    const [died] = await runner.handle(entered);
    expect(opened).toHaveLength(2);
    expect(died?.spoken).toBe("Cold.");
    expect(agent.requests).toHaveLength(2);
    expect(agent.requests[1]?.runId).toBe("run-3");
    expect(agent.requests[1]?.images).toEqual([join(folder, "run-3.jpg")]);
  });
});
