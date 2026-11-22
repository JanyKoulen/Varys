import { describe, expect, it } from "vitest";
import type { HandOff, VoiceProfile } from "../../src/core/providers.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { VoiceConfigError } from "../../src/voice/config-values.js";
import { createLiveConversation } from "../../src/voice/live-conversation/index.js";
import { liveInstructions } from "../../src/voice/live-conversation/instructions.js";
import type { LiveSocket } from "../../src/voice/live-conversation/openai.js";

const fakeKey = "test-key-not-real";
const profile: VoiceProfile = {
  userName: "Alex",
  tone: "Dry and friendly.",
  digest: "Alex just got home. Briefing given. 2 PRs waiting.",
};

interface FakeServer {
  url: string;
  headers: Record<string, string>;
  sent: Record<string, unknown>[];
  socket: LiveSocket;
  closed: boolean;
  emit(event: Record<string, unknown>): void;
  sentOfType(type: string): Record<string, unknown>[];
}

function setup(
  options: {
    handOff?: HandOff;
    closeTimeoutMs?: number;
    startTimeoutMs?: number;
    settings?: Record<string, unknown>;
    now?: () => number;
  } = {},
) {
  const servers: FakeServer[] = [];
  const errors: string[] = [];
  const config = parseVoiceConfig(
    { openai: { apiKey: fakeKey }, voice: { liveConversation: options.settings ?? {} } },
    { env: {}, modelsDir: "/home/user/.varys/models" },
  );
  const live = createLiveConversation(config, {
    onError: (message) => errors.push(message),
    closeTimeoutMs: options.closeTimeoutMs ?? 1000,
    ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    connect: (url, headers) => {
      const server: FakeServer = {
        url,
        headers,
        sent: [],
        closed: false,
        socket: {
          send: (text) => server.sent.push(JSON.parse(text)),
          close: () => {
            server.closed = true;
          },
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        },
        emit: (event) => server.socket.onmessage?.(JSON.stringify(event)),
        sentOfType: (type) => server.sent.filter((event) => event.type === type),
      };
      servers.push(server);
      return server.socket;
    },
  });
  const tasks: string[] = [];
  const handOff: HandOff =
    options.handOff ??
    (async (words) => {
      tasks.push(words);
    });
  const session = live.start(profile, handOff);
  const server = servers[0];
  if (server === undefined) throw new Error("no connection");
  return { session, server, tasks, errors };
}

/** Lets the hand-off's promise run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function base64Pcm(samples: number[]): string {
  const bytes = Buffer.alloc(samples.length * 2);
  for (const [i, sample] of samples.entries()) bytes.writeInt16LE(sample, i * 2);
  return bytes.toString("base64");
}

describe("GPT-Live conversation", () => {
  it("names the agent that does the work, and no agent when it is unknown", () => {
    const text = liveInstructions({
      ...profile,
      agentLabel: "Claude Code",
      agentShortLabel: "Claude",
    });
    expect(text).toContain("to their Claude Code sessions or starts a new task for Claude.");
    expect(liveInstructions(profile)).toContain(
      "to their agent sessions or starts a new task for the agent.",
    );
    expect(liveInstructions(profile)).toContain(". The agent can use Alex's apps");
  });

  it("replies in the user's language when one is set, and says nothing of it otherwise", () => {
    expect(liveInstructions({ ...profile, language: "Swedish" })).toContain(
      "Alex speaks Swedish with you: always reply in Swedish.",
    );
    expect(liveInstructions(profile)).not.toContain("speaks");
  });

  it("names Codex, not Claude, when Codex does the work", () => {
    const text = liveInstructions({ ...profile, agentLabel: "Codex" });
    expect(text).toContain("to their Codex sessions or starts a new task for Codex.");
    expect(text).toContain("Never repeat, summarise or reword what Varys or Codex said");
    expect(text).not.toContain("Claude");
  });

  it("starts a client-delegated session with the live profile", () => {
    const { server } = setup({ settings: { openai: { voice: "cedar" } } });
    server.socket.onopen?.();

    expect(server.url).toBe("wss://api.openai.com/v1/live/sessions");
    expect(server.headers).toEqual({ Authorization: `Bearer ${fakeKey}` });
    const [start] = server.sent;
    expect(start?.type).toBe("session.start");
    const session = start?.session as Record<string, unknown>;
    expect(session.model).toBe("gpt-live-1");
    expect(session.delegation).toEqual({ type: "client" });
    expect(session.audio).toEqual({
      format: { type: "audio/pcm", rate: 16_000 },
      output: { voice: "cedar" },
    });
    expect(session.instructions).toContain("on Alex's computer");
    expect(session.instructions).toContain("Dry and friendly.");
    expect(session.instructions).toContain("Delegation policy:");
    // It only listens: everything goes on, and the agent gives every answer.
    expect(session.instructions).toContain("Delegate to the backend everything Alex says to you");
    expect(session.instructions).toContain("Never answer a question, never do a task yourself");
    expect(session.instructions).not.toContain("Answer it yourself");
    expect(session.instructions).toContain(
      "Never repeat, summarise or reword what Varys or the agent said",
    );
    expect(session.input).toEqual([
      {
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: "Earlier today, for background only. Don't bring it up again unless Alex asks:\nAlex just got home. Briefing given. 2 PRs waiting.\nWait for the user to speak.",
          },
        ],
      },
    ]);
  });

  it("holds microphone audio and background until the session has started", () => {
    const { session, server } = setup();
    server.socket.onopen?.();
    session.sendAudio(new Int16Array([1, -1]));
    session.inform('Alex just said to you: "check the build".');
    expect(server.sentOfType("session.input_audio.append")).toEqual([]);
    expect(server.sentOfType("session.thinking.append")).toEqual([]);

    server.emit({ type: "session.started", session: { id: "sess_1" } });
    session.sendAudio(new Int16Array([256]));
    session.inform("And a second note.");

    expect(server.sentOfType("session.input_audio.append").map((event) => event.audio)).toEqual([
      base64Pcm([1, -1]),
      base64Pcm([256]),
    ]);
    // The background goes out before the audio, so the model knows it when it hears the user.
    const types = server.sent.map((event) => event.type);
    expect(types.indexOf("session.thinking.append")).toBeLessThan(
      types.indexOf("session.input_audio.append"),
    );
    expect(server.sentOfType("session.thinking.append")).toEqual([
      expect.objectContaining({
        delegation_id: null,
        content: 'Alex just said to you: "check the build".',
      }),
      expect.objectContaining({ delegation_id: null, content: "And a second note." }),
    ]);
  });

  it("hands on the user's words as said, and tells the live voice to say nothing", async () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({
      type: "session.input_transcript.delta",
      delta: "Create a GitHub issue",
      start_ms: 0,
      end_ms: 900,
    });
    server.emit({
      type: "session.input_transcript.delta",
      delta: " about the login bug.",
      start_ms: 900,
      end_ms: 1800,
    });
    server.emit({
      type: "session.delegation.created",
      offset_ms: 1900,
      delegation: { id: "del_1", type: "delegation", target: "client" },
    });
    server.emit({ type: "session.output_transcript.delta", delta: "On it." });
    await settle();
    await settle();

    expect(tasks).toEqual(["Create a GitHub issue about the login bug."]);
    // Varys and Claude do all the talking: the live voice is never asked to say anything.
    expect(server.sentOfType("session.commentary.append")).toEqual([]);
    expect(server.sentOfType("session.thinking.append")).toEqual([
      expect.objectContaining({
        delegation_id: "del_1",
        content: "Varys has dealt with it. Say nothing about it.",
      }),
    ]);
  });

  it("tells the live voice once Varys has dealt with the words, not before", async () => {
    let finish = () => {};
    const { server } = setup({
      handOff: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Email my sister." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    expect(server.sentOfType("session.thinking.append")).toEqual([]);
    finish();
    await settle();
    expect(server.sentOfType("session.thinking.append")).toEqual([
      expect.objectContaining({ delegation_id: "del_1" }),
    ]);
  });

  it("hands the words on the moment the live voice delegates, without waiting", () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Check the build." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });

    expect(tasks).toEqual(["Check the build."]);
  });

  it("hands on nothing when the live voice delegates words Varys already dealt with", async () => {
    const { server, session, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Play Last Christmas." });
    session.forget();
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();

    expect(tasks).toEqual([""]);
  });

  it("gives each delegation only what was said since the previous one", async () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Open my pull requests." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    server.emit({ type: "session.output_transcript.delta", delta: "You have two." });
    server.emit({ type: "session.input_transcript.delta", delta: "Merge the first one." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_2", target: "client" },
    });
    await settle();
    await settle();

    expect(tasks).toEqual(["Open my pull requests.", "Merge the first one."]);
  });

  it("leaves out small talk the live voice answered, but keeps the answer to its question", async () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Are you still here?" });
    server.emit({ type: "session.output_transcript.delta", delta: "Yes, I'm here." });
    server.emit({ type: "session.input_transcript.delta", delta: "Book a table." });
    server.emit({ type: "session.output_transcript.delta", delta: "Where?" });
    server.emit({ type: "session.input_transcript.delta", delta: " At Luigi's." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();

    expect(tasks).toEqual(["Book a table. At Luigi's."]);
  });

  it("keeps a request the live voice only promised to do", async () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Play Last Christmas." });
    server.emit({ type: "session.output_transcript.delta", delta: "Okay, getting that on." });
    server.emit({ type: "session.input_transcript.delta", delta: " Where's the music?" });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();

    expect(tasks).toEqual(["Play Last Christmas. Where's the music?"]);
  });

  it("keeps the start of a request the live voice only said 'Mhm.' to", async () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({
      type: "session.input_transcript.delta",
      delta: "What would be cool for a demo video, like the music part, and",
    });
    server.emit({ type: "session.output_transcript.delta", delta: "Mhm." });
    server.emit({ type: "session.input_transcript.delta", delta: " you lowering the music." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();

    expect(tasks).toEqual([
      "What would be cool for a demo video, like the music part, and you lowering the music.",
    ]);
  });

  it("leaves out words said long before the request", async () => {
    let time = 0;
    const { server, tasks } = setup({ now: () => time });
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Much as possible." });
    time += 90_000;
    server.emit({ type: "session.input_transcript.delta", delta: "Play One of the Girls." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();

    expect(tasks).toEqual(["Play One of the Girls."]);
  });

  it("doesn't take the user's late full stop as a new turn that cuts the reply in two", async () => {
    const { server, session } = setup();
    const updates: string[] = [];
    session.onTranscript((update) => updates.push(`${update.speaker}:${update.text}`));
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "What about the six number" });
    server.emit({ type: "session.output_transcript.delta", delta: "Checking" });
    server.emit({ type: "session.input_transcript.delta", delta: "." });
    server.emit({ type: "session.output_transcript.delta", delta: " that." });

    expect(updates).toEqual([
      "user:What about the six number",
      "assistant:Checking",
      "assistant: that.",
    ]);
  });

  it("forgets what Varys already dealt with", async () => {
    const { server, session, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Play Last Christmas." });
    server.emit({ type: "session.output_transcript.delta", delta: "On it." });
    session.forget();
    server.emit({ type: "session.input_transcript.delta", delta: "Turn it up." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();

    expect(tasks).toEqual(["Turn it up."]);
  });

  it("reports a hand-off that fails, and still tells the live voice to say nothing", async () => {
    const { server, errors } = setup({
      handOff: async () => {
        throw new Error("router broke");
      },
    });
    server.emit({ type: "session.started" });
    server.emit({ type: "session.input_transcript.delta", delta: "Check my email." });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();

    expect(server.sentOfType("session.thinking.append")).toEqual([
      expect.objectContaining({ delegation_id: "del_1" }),
    ]);
    expect(errors).toEqual(["handing on failed: router broke"]);
  });

  it("keeps background within the append limit", () => {
    const { server, session } = setup();
    server.emit({ type: "session.started" });
    session.inform("x".repeat(5000));
    expect(String(server.sentOfType("session.thinking.append")[0]?.content)).toHaveLength(1800);
  });

  it("ignores delegations for other targets", async () => {
    const { server, tasks } = setup();
    server.emit({ type: "session.started" });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "responses" },
    });
    await settle();
    expect(tasks).toEqual([]);
  });

  it("closes gracefully and reports the reason", async () => {
    const { session, server } = setup();
    server.emit({ type: "session.started" });
    const closing = session.close();
    expect(server.sentOfType("session.close")).toHaveLength(1);
    server.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 12 } });
    await closing;
    await session.ended;
    expect(session.endReason).toBe("close_requested");
    expect(server.closed).toBe(true);
  });

  it("tells the live voice nothing once closing started", async () => {
    let finish = () => {};
    const { session, server } = setup({
      handOff: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    server.emit({ type: "session.started" });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    void session.close();
    finish();
    await settle();
    expect(server.sentOfType("session.thinking.append")).toEqual([]);
  });

  it("gives up waiting for the close confirmation after a timeout", async () => {
    const { session, server, errors } = setup({ closeTimeoutMs: 5 });
    server.emit({ type: "session.started" });
    await session.close();
    expect(session.endReason).toBe("close_timeout");
    expect(server.closed).toBe(true);
    expect(errors[0]).toContain("did not confirm closing");
  });

  it("ends when the connection drops", async () => {
    const { session, server } = setup();
    server.emit({ type: "session.started" });
    server.socket.onclose?.();
    await session.ended;
    expect(session.endReason).toBe("connection_lost");
  });

  it("gives up when the connection opens but the session never starts", async () => {
    const { session, server, errors } = setup({ startTimeoutMs: 5 });
    server.socket.onopen?.();
    session.sendAudio(new Int16Array(160));
    await session.ended;
    expect(session.endReason).toBe("could_not_connect");
    expect(server.closed).toBe(true);
    expect(errors).toContain("the session did not start in time");
  });

  it("keeps a session that started, however long it then runs", async () => {
    const { session, server } = setup({ startTimeoutMs: 5 });
    server.emit({ type: "session.started" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.endReason).toBeUndefined();
    expect(server.closed).toBe(false);
  });

  it("says it could not connect when the connection ends before the session starts", async () => {
    const { session, server } = setup();
    server.socket.onerror?.(new Error("could not connect to OpenAI GPT-Live"));
    server.socket.onclose?.();
    await session.ended;
    expect(session.endReason).toBe("could_not_connect");
  });

  it("ends at once when OpenAI turns down the key or the account is out of credit", async () => {
    for (const [code, reason] of [
      ["invalid_api_key", "key_rejected"],
      ["insufficient_quota", "out_of_credit"],
      ["credit_balance_exhausted", "out_of_credit"],
      ["organization_spend_limit_exceeded", "out_of_credit"],
    ] as const) {
      const { session, server } = setup();
      server.emit({ type: "session.started" });
      server.emit({ type: "error", error: { message: "No.", code } });
      await session.ended;
      expect(session.endReason).toBe(reason);
      expect(server.closed).toBe(true);
    }
  });

  it("keeps the session on an error it can carry on from", () => {
    const { session, server } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "error", error: { message: "Bad event.", code: "invalid_value" } });
    expect(session.endReason).toBeUndefined();
    expect(server.closed).toBe(false);
  });

  it("reports server errors without leaking key fragments", () => {
    const { server, errors } = setup();
    server.emit({
      type: "error",
      error: {
        message: "Incorrect API key provided: sk-proj-abc*****wxyz",
        code: "invalid_api_key",
      },
    });
    expect(errors).toEqual(["Incorrect API key provided: [redacted] (invalid_api_key)"]);
  });

  it("explains how to fix a missing key", () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir: "/home/user/.varys/models" });
    expect(() => createLiveConversation(config)).toThrow(VoiceConfigError);
  });
});
