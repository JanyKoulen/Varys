import { randomUUID } from "node:crypto";
import type {
  AudioStream,
  Delegate,
  LiveConversation,
  LiveSession,
  VoiceProfile,
} from "../../core/index.js";
import { createAsyncQueue } from "../async-queue.js";
import { pcm16FromBytes } from "../audio.js";
import { createAudioPacer } from "../audio-pacer.js";
import type { OpenAILiveConversationSettings } from "../config.js";
import { redactKeys } from "../openai-http.js";
import type { Secret } from "../secret.js";
import { liveContextMessage, liveInstructions } from "./instructions.js";

const liveUrl = "wss://api.openai.com/v1/live/sessions";
/** The session runs at the microphone pipeline's rate, so input needs no resampling. */
const sampleRate = 16_000;
/** Appended context is limited to 500 tokens; stay well under that. */
const maxAppendChars = 1800;
/** Transcript deltas can trail the delegation event slightly. */
const defaultTranscriptSettleMs = 300;
const defaultCloseTimeoutMs = 15_000;
const maxTaskChars = 2000;
const contextTurns = 6;

export interface LiveSocket {
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((text: string) => void) | null;
  onclose: (() => void) | null;
  onerror: ((error: Error) => void) | null;
}

export type ConnectLiveSocket = (url: string, headers: Record<string, string>) => LiveSocket;

export interface TranscriptUpdate {
  speaker: "user" | "assistant";
  text: string;
}

export interface OpenAILiveSession extends LiveSession {
  /** Microphone audio: mono PCM16 at 16 kHz. Audio sent before the session is ready is held. */
  sendAudio(samples: Int16Array): void;
  /** The assistant's speech, mono PCM16 at 16 kHz, in playback order. */
  readonly audio: AudioStream;
  onTranscript(handler: (update: TranscriptUpdate) => void): () => void;
  /**
   * Has the model say something to the user in the conversation's own voice, e.g. an agent's
   * message. False when the session isn't ready to speak.
   */
  tell(text: string): boolean;
  /** Why the session ended, once it has: OpenAI's close reason, or "connection_lost". */
  readonly endReason: string | undefined;
}

export interface OpenAILiveConversation extends LiveConversation {
  start(profile: VoiceProfile, delegate: Delegate): OpenAILiveSession;
}

export interface OpenAILiveConversationOptions extends OpenAILiveConversationSettings {
  apiKey: Secret;
  connect?: ConnectLiveSocket;
  onError?: (message: string) => void;
  transcriptSettleMs?: number;
  closeTimeoutMs?: number;
}

export function createOpenAILiveConversation(
  options: OpenAILiveConversationOptions,
): OpenAILiveConversation {
  return {
    start: (profile, delegate) => startSession(options, profile, delegate),
  };
}

interface Turn {
  speaker: "user" | "assistant";
  text: string;
}

function startSession(
  options: OpenAILiveConversationOptions,
  profile: VoiceProfile,
  delegate: Delegate,
): OpenAILiveSession {
  const connect = options.connect ?? connectWebSocket;
  const onError =
    options.onError ?? ((message: string) => console.error(`Live conversation: ${message}`));
  const settleMs = options.transcriptSettleMs ?? defaultTranscriptSettleMs;
  const audio = createAsyncQueue<{ samples: Int16Array; sampleRate: number; channels: number }>();
  const transcriptHandlers = new Set<(update: TranscriptUpdate) => void>();
  const turns: Turn[] = [];
  let pendingAudio: Int16Array[] = [];
  let requestSinceHandoff = "";
  let started = false;
  let closing = false;
  let ended = false;
  let endReason: string | undefined;
  let resolveEnded = () => {};
  const endedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });

  const socket = connect(liveUrl, { Authorization: `Bearer ${options.apiKey.reveal()}` });

  const send = (event: Record<string, unknown>) => {
    if (ended) return;
    socket.send(JSON.stringify({ event_id: randomUUID(), ...event }));
  };

  const finish = (reason: string) => {
    if (ended) return;
    ended = true;
    endReason = reason;
    pendingAudio = [];
    pacer.clear();
    audio.end();
    socket.close();
    resolveEnded();
  };

  const pacer = createAudioPacer({
    sampleRate,
    send: (samples) => {
      const bytes = Buffer.alloc(samples.length * 2);
      for (let i = 0; i < samples.length; i++) bytes.writeInt16LE(samples[i] ?? 0, i * 2);
      send({ type: "session.input_audio.append", audio: bytes.toString("base64") });
    },
  });
  const sendAudioNow = (samples: Int16Array) => pacer.push(samples);

  const recordTranscript = (speaker: Turn["speaker"], text: string) => {
    const last = turns.at(-1);
    if (last !== undefined && last.speaker === speaker) last.text += text;
    else turns.push({ speaker, text });
    if (turns.length > 50) turns.shift();
    if (speaker === "user") requestSinceHandoff += text;
    for (const handler of [...transcriptHandlers]) {
      try {
        handler({ speaker, text });
      } catch (error) {
        onError(
          `a transcript handler failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  const handleDelegation = async (delegationId: string) => {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const request = requestSinceHandoff.trim();
    requestSinceHandoff = "";
    const task = buildTask(request, turns);
    let content: string;
    try {
      const result = (await delegate(task)).trim();
      content = result === "" ? "The task is done; there is nothing to report." : result;
    } catch (error) {
      onError(
        `the delegated task failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      content = "The agent couldn't finish that task, so it has not been done.";
    }
    if (ended || closing) return;
    send({
      type: "session.commentary.append",
      delegation_id: delegationId,
      content: content.slice(0, maxAppendChars),
    });
  };

  const handleEvent = (event: Record<string, unknown>) => {
    switch (event.type) {
      case "session.started": {
        started = true;
        // What was said while the session started is the start of the request, so none of it
        // is dropped.
        for (const samples of pendingAudio) pacer.push(samples, { keep: true });
        pendingAudio = [];
        return;
      }
      case "session.output_audio.delta": {
        if (typeof event.delta !== "string") return;
        const bytes = Buffer.from(event.delta, "base64");
        if (bytes.byteLength % 2 !== 0) return;
        audio.push({ samples: pcm16FromBytes(bytes), sampleRate, channels: 1 });
        return;
      }
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        if (typeof event.delta !== "string") return;
        recordTranscript(
          event.type === "session.input_transcript.delta" ? "user" : "assistant",
          event.delta,
        );
        return;
      }
      case "session.delegation.created": {
        const delegation = event.delegation;
        if (typeof delegation !== "object" || delegation === null) return;
        if (!("id" in delegation) || typeof delegation.id !== "string") return;
        if (!("target" in delegation) || delegation.target !== "client") return;
        void handleDelegation(delegation.id);
        return;
      }
      case "error": {
        onError(describeError(event.error));
        return;
      }
      case "session.closed": {
        finish(typeof event.reason === "string" ? event.reason : "closed");
        return;
      }
    }
  };

  socket.onopen = () => {
    send({
      type: "session.start",
      session: {
        model: options.model,
        instructions: liveInstructions(profile),
        input: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: liveContextMessage(profile) }],
          },
        ],
        audio: {
          format: { type: "audio/pcm", rate: sampleRate },
          output: { voice: options.voice },
        },
        delegation: { type: "client" },
      },
    });
  };
  socket.onmessage = (text) => {
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      onError("received a message that is not JSON");
      return;
    }
    if (typeof event === "object" && event !== null) handleEvent(event as Record<string, unknown>);
  };
  socket.onerror = (error) => onError(redactKeys(error.message));
  socket.onclose = () => finish(endReason ?? "connection_lost");

  return {
    ended: endedPromise,
    get audio() {
      return audio;
    },
    get endReason() {
      return endReason;
    },
    tell(text) {
      if (ended || closing || !started) return false;
      send({
        type: "session.commentary.append",
        delegation_id: null,
        content: `Say this to ${profile.userName} now, keeping its meaning: ${text}`.slice(
          0,
          maxAppendChars,
        ),
      });
      return true;
    },
    sendAudio(samples) {
      if (ended || closing || samples.length === 0) return;
      if (started) sendAudioNow(samples);
      else pendingAudio.push(samples);
    },
    onTranscript(handler) {
      transcriptHandlers.add(handler);
      return () => {
        transcriptHandlers.delete(handler);
      };
    },
    async close() {
      if (ended) return;
      if (!started) {
        finish("close_requested");
        return;
      }
      if (!closing) {
        closing = true;
        send({ type: "session.close" });
        const timer = setTimeout(() => {
          onError("the session did not confirm closing; final usage is unknown");
          finish("close_timeout");
        }, options.closeTimeoutMs ?? defaultCloseTimeoutMs);
        void endedPromise.then(() => clearTimeout(timer));
      }
      await endedPromise;
    },
  };
}

/**
 * The delegation event carries no task text, so the task is rebuilt from what the user said
 * since the previous handoff, plus a little earlier conversation for context.
 */
function buildTask(request: string, turns: readonly Turn[]): string {
  const lines = turns
    .slice(-contextTurns)
    .filter((turn) => turn.text.trim() !== "")
    .map((turn) => `${turn.speaker === "user" ? "User" : "Varys"}: ${turn.text.trim()}`);
  const lastUserTurn = turns.findLast((turn) => turn.speaker === "user")?.text.trim() ?? "";
  const spoken = `"${request === "" ? lastUserTurn : request}"`;
  const task = `The user asked Varys, by voice: ${spoken}\n\nRecent conversation (transcribed speech, may contain mistakes):\n${lines.join("\n")}`;
  return task.slice(0, maxTaskChars);
}

function describeError(error: unknown): string {
  if (typeof error !== "object" || error === null) return "unknown error";
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  const code = "code" in error && typeof error.code === "string" ? ` (${error.code})` : "";
  return redactKeys(`${message || "unknown error"}${code}`);
}

function connectWebSocket(url: string, headers: Record<string, string>): LiveSocket {
  const ws = new WebSocket(url, { headers });
  const socket: LiveSocket = {
    send: (text) => ws.send(text),
    close: () => ws.close(),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  let opened = false;
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    socket.onclose?.();
  };
  ws.onopen = () => {
    opened = true;
    socket.onopen?.();
  };
  ws.onmessage = (event) => {
    if (typeof event.data === "string") socket.onmessage?.(event.data);
  };
  ws.onclose = closeOnce;
  ws.onerror = () => {
    if (closed) return;
    socket.onerror?.(
      new Error(
        opened
          ? "the connection to OpenAI failed"
          : "could not connect to OpenAI GPT-Live; check the API key and the network",
      ),
    );
    // Node's WebSocket reports a rejected handshake with an error event and no close event.
    if (!opened || ws.readyState !== WebSocket.OPEN) closeOnce();
  };
  return socket;
}
