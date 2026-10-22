import { describe, expect, it } from "vitest";
import type { Delegate, VoiceProfile } from "../../src/core/index.js";
import { parseVoiceConfig, VoiceConfigError } from "../../src/voice/config.js";
import { createLiveConversation } from "../../src/voice/live-conversation/index.js";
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
  sent: Array<Record<string, unknown>>;
  socket: LiveSocket;
  closed: boolean;
  emit(event: Record<string, unknown>): void;
  sentOfType(type: string): Array<Record<string, unknown>>;
}

function setup(
  options: {
    delegate?: Delegate;
    closeTimeoutMs?: number;
    settings?: Record<string, unknown>;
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
    transcriptSettleMs: 0,
    closeTimeoutMs: options.closeTimeoutMs ?? 1000,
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
  const delegate: Delegate =
    options.delegate ??
    (async (task) => {
      tasks.push(task);
      return "Done: opened issue 42.";
    });
  const session = live.start(profile, delegate);
  const server = servers[0];
  if (server === undefined) throw new Error("no connection");
  return { session, server, tasks, errors };
}

/** Lets the settle delay and delegate promise run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function base64Pcm(samples: number[]): string {
  const bytes = Buffer.alloc(samples.length * 2);
  for (const [i, sample] of samples.entries()) bytes.writeInt16LE(sample, i * 2);
  return bytes.toString("base64");
}

describe("GPT-Live conversation", () => {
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
    expect(session.instructions).toContain("Never guess about Alex's data or anything current");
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

  it("holds microphone audio until the session has started", () => {
    const { session, server } = setup();
    server.socket.onopen?.();
    session.sendAudio(new Int16Array([1, -1]));
    expect(server.sentOfType("session.input_audio.append")).toEqual([]);

    server.emit({ type: "session.started", session: { id: "sess_1" } });
    session.sendAudio(new Int16Array([256]));

    expect(server.sentOfType("session.input_audio.append").map((event) => event.audio)).toEqual([
      base64Pcm([1, -1]),
      base64Pcm([256]),
    ]);
  });

  it("streams the assistant's audio as 16 kHz PCM16", async () => {
    const { session, server } = setup();
    server.emit({ type: "session.started" });
    server.emit({ type: "session.output_audio.delta", delta: base64Pcm([5, -5]) });
    server.emit({ type: "session.closed", reason: "close_requested" });

    const chunks = [];
    for await (const chunk of session.audio) chunks.push(chunk);
    expect(chunks).toEqual([{ samples: new Int16Array([5, -5]), sampleRate: 16_000, channels: 1 }]);
  });

  it("hands the user's request to the agent and returns the result as commentary", async () => {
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

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toContain(
      'The user asked Varys, by voice: "Create a GitHub issue about the login bug."',
    );
    expect(tasks[0]).toContain("Varys: On it.");
    expect(server.sentOfType("session.commentary.append")).toEqual([
      expect.objectContaining({ delegation_id: "del_1", content: "Done: opened issue 42." }),
    ]);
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

    expect(tasks[1]).toContain('by voice: "Merge the first one."');
    expect(tasks[1]).toContain("User: Open my pull requests.");
  });

  it("says the task failed when the agent throws", async () => {
    const { server, errors } = setup({
      delegate: async () => {
        throw new Error("agent timed out");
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

    expect(server.sentOfType("session.commentary.append")[0]?.content).toBe(
      "The agent couldn't finish that task, so it has not been done.",
    );
    expect(errors).toEqual(["the delegated task failed: agent timed out"]);
  });

  it("keeps commentary within the append limit", async () => {
    const { server } = setup({ delegate: async () => "x".repeat(5000) });
    server.emit({ type: "session.started" });
    server.emit({
      type: "session.delegation.created",
      delegation: { id: "del_1", target: "client" },
    });
    await settle();
    await settle();
    expect(String(server.sentOfType("session.commentary.append")[0]?.content)).toHaveLength(1800);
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

  it("drops results that arrive after closing started", async () => {
    let finish: (value: string) => void = () => {};
    const { session, server } = setup({
      delegate: () =>
        new Promise((resolve) => {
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
    finish("Too late.");
    await settle();
    expect(server.sentOfType("session.commentary.append")).toEqual([]);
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
