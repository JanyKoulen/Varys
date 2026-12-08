import { randomUUID } from "node:crypto";
import type { HandOff, LiveConversation, LiveSession, VoiceProfile } from "../../core/providers.js";
import { errorMessage, isRecord } from "../../core/unknown.js";
import { pcm16ToBytes } from "../audio.js";
import { createAudioPacer } from "../audio-pacer.js";
import type { OpenAILiveConversationSettings } from "../config.js";
import { redactKeys } from "../openai-http.js";
import type { Secret } from "../secret.js";
import { liveContextMessage, liveInstructions } from "./instructions.js";
import { onlyListens, promisesWork } from "./promises.js";

// The live voice over OpenAI's GPT-Live WebSocket: during a conversation it hears the microphone,
// writes down what the user says and decides when a request is ready to hand on. Varys says
// everything in its own voice, so the live voice's audio is dropped and only its words are used.

const liveUrl = "wss://api.openai.com/v1/live/sessions";
/** The session runs at the microphone pipeline's rate, so input needs no resampling. */
const sampleRate = 16_000;
/** Appended context is limited to 500 tokens; stay well under that. */
const maxAppendChars = 1800;
/**
 * What the live voice is told once Varys has dealt with what it handed on. Varys says its own
 * replies and Claude its answers, in Varys's one voice, so the live voice has nothing to add.
 */
const dealtWith = "Varys has dealt with it. Say nothing about it.";
const defaultCloseTimeoutMs = 15_000;
/**
 * How long a session may take to start. A server that takes the connection and then says nothing
 * would otherwise leave the user talking to no one until the conversation went quiet.
 */
const defaultStartTimeoutMs = 10_000;
const maxWordsChars = 2000;
/**
 * Words the user said this long before they spoke again are an older thought, not the start of
 * the request they make now: a fragment Varys let go by a minute ago isn't part of it.
 */
const staleWordsMs = 45_000;

/**
 * Error codes after which the session can't go on, by why: OpenAI turned down the key, or the
 * account has no credit or hit its spend limit. Anything else is reported and the session goes
 * on. https://developers.openai.com/api/docs/guides/error-codes
 */
const fatalCodes = new Map<string, "key_rejected" | "out_of_credit">([
  ["invalid_api_key", "key_rejected"],
  ["insufficient_quota", "out_of_credit"],
  ["credit_balance_exhausted", "out_of_credit"],
  ["organization_spend_limit_exceeded", "out_of_credit"],
  ["billing_hard_limit_reached", "out_of_credit"],
]);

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

/**
 * One conversation with GPT-Live. It hears the microphone, writes down what the user says and
 * hands it on. What it says itself comes as words only: its audio is let go, since Varys says
 * everything in one voice of its own.
 */
export interface OpenAILiveSession extends LiveSession {
  /** Microphone audio: mono PCM16 at 16 kHz. Audio sent before the session is ready is held. */
  sendAudio(samples: Int16Array): void;
  onTranscript(handler: (update: TranscriptUpdate) => void): () => void;
  /**
   * Gives the model background it doesn't say, e.g. what the user said to Varys before the
   * conversation opened. Background given before the session is ready is held.
   */
  inform(text: string): void;
  /** Leaves what the user said so far out of the next hand-off: Varys dealt with it. */
  forget(): void;
  /**
   * Why the session ended, once it has: OpenAI's close reason, "connection_lost",
   * "could_not_connect" when it never started, or "key_rejected" and "out_of_credit" when
   * OpenAI turned the session down for the key or the account.
   */
  readonly endReason: string | undefined;
}

export interface OpenAILiveConversation extends LiveConversation {
  start(profile: VoiceProfile, handOff: HandOff): OpenAILiveSession;
}

export interface OpenAILiveConversationOptions extends OpenAILiveConversationSettings {
  apiKey: Secret;
  connect?: ConnectLiveSocket;
  onError?: (message: string) => void;
  closeTimeoutMs?: number;
  startTimeoutMs?: number;
  now?: () => number;
}

export function createOpenAILiveConversation(
  options: OpenAILiveConversationOptions,
): OpenAILiveConversation {
  return {
    start: (profile, handOff) => startSession(options, profile, handOff),
  };
}

function startSession(
  options: OpenAILiveConversationOptions,
  profile: VoiceProfile,
  handOff: HandOff,
): OpenAILiveSession {
  const connect = options.connect ?? connectWebSocket;
  const onError =
    options.onError ?? ((message: string) => console.error(`Live conversation: ${message}`));
  const now = options.now ?? Date.now;
  const transcriptHandlers = new Set<(update: TranscriptUpdate) => void>();
  let lastSpeaker: TranscriptUpdate["speaker"] | undefined;
  let pendingAudio: Int16Array[] = [];
  let pendingNotes: string[] = [];
  let requestSinceHandoff = "";
  /** When the user's words last came in. */
  let lastUserAt = 0;
  /** What the live voice last said, to tell whether it asked the user something. */
  let lastAssistantTurn = "";
  let started = false;
  let closing = false;
  let ended = false;
  let endReason: string | undefined;
  let resolveEnded = () => {};
  const endedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });

  const socket = connect(liveUrl, { Authorization: `Bearer ${options.apiKey.reveal()}` });
  const startTimer = setTimeout(() => {
    if (started) return;
    onError("the session did not start in time");
    finish("could_not_connect");
  }, options.startTimeoutMs ?? defaultStartTimeoutMs);
  startTimer.unref?.();
  void endedPromise.then(() => clearTimeout(startTimer));

  const send = (event: Record<string, unknown>) => {
    if (ended) return;
    socket.send(JSON.stringify({ event_id: randomUUID(), ...event }));
  };

  const finish = (reason: string) => {
    if (ended) return;
    ended = true;
    endReason = reason;
    pendingAudio = [];
    pendingNotes = [];
    pacer.clear();
    socket.close();
    resolveEnded();
  };

  const pacer = createAudioPacer({
    sampleRate,
    send: (samples) => {
      const audio = Buffer.from(pcm16ToBytes(samples).buffer).toString("base64");
      send({ type: "session.input_audio.append", audio });
    },
  });
  const sendAudioNow = (samples: Int16Array) => pacer.push(samples);
  const sendNote = (text: string) =>
    send({
      type: "session.thinking.append",
      delegation_id: null,
      content: text.slice(0, maxAppendChars),
    });

  const recordTranscript = (speaker: TranscriptUpdate["speaker"], text: string) => {
    // The user's last full stop or comma can come on its own once the reply has begun. It is
    // no new turn: taken as one, it cut the reply in two ("Checking" … "that.") and opened the
    // next request with ". Uh,".
    if (speaker === "user" && lastSpeaker === "assistant" && !/[\p{L}\p{N}]/u.test(text)) return;
    if (speaker === "user") {
      // Words the live voice answered itself, without asking anything back, were small talk:
      // they aren't part of the next request. "On it." didn't answer them, so they stay, and so
      // does a "Mhm." said while the user paused in the middle of a long request.
      if (
        lastSpeaker === "assistant" &&
        !lastAssistantTurn.trim().endsWith("?") &&
        !promisesWork(lastAssistantTurn) &&
        !onlyListens(lastAssistantTurn)
      ) {
        requestSinceHandoff = "";
      }
      if (now() - lastUserAt > staleWordsMs) requestSinceHandoff = "";
      lastUserAt = now();
      requestSinceHandoff += text;
    } else {
      lastAssistantTurn = lastSpeaker === "assistant" ? lastAssistantTurn + text : text;
    }
    lastSpeaker = speaker;
    for (const handler of [...transcriptHandlers]) {
      try {
        handler({ speaker, text });
      } catch (error) {
        onError(`a transcript handler failed: ${errorMessage(error)}`);
      }
    }
  };

  /**
   * The delegation event carries no text, so the words are what the user said since the
   * previous hand-off, as heard, leaving out what the live voice already answered. They go on
   * at once: Varys gathers the user's words itself and waits for any that come late, so there
   * is nothing to wait for here. Once Varys has dealt with them, the live voice is told so.
   */
  const handleDelegation = async (delegationId: string) => {
    const words = requestSinceHandoff.trim().slice(0, maxWordsChars);
    requestSinceHandoff = "";
    try {
      await handOff(words);
    } catch (error) {
      onError(`handing on failed: ${errorMessage(error)}`);
    }
    if (ended || closing) return;
    send({ type: "session.thinking.append", delegation_id: delegationId, content: dealtWith });
  };

  const handleEvent = (event: Record<string, unknown>) => {
    switch (event.type) {
      case "session.started": {
        started = true;
        // Background comes first, so the model knows it before it hears the user. What was
        // said while the session started is the start of the request, so none of it is
        // dropped, and it goes out at once, so the session isn't left hearing the user late.
        for (const note of pendingNotes) sendNote(note);
        pendingNotes = [];
        pacer.pushHeld(pendingAudio);
        pendingAudio = [];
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
        const code = isRecord(event.error) ? event.error.code : undefined;
        const fatal = typeof code === "string" ? fatalCodes.get(code) : undefined;
        if (fatal !== undefined) finish(fatal);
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
    if (isRecord(event)) handleEvent(event);
  };
  socket.onerror = (error) => onError(redactKeys(error.message));
  socket.onclose = () => finish(endReason ?? (started ? "connection_lost" : "could_not_connect"));

  return {
    ended: endedPromise,
    get endReason() {
      return endReason;
    },
    inform(text) {
      if (ended || closing) return;
      if (started) sendNote(text);
      else pendingNotes.push(text);
    },
    forget() {
      requestSinceHandoff = "";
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

function describeError(error: unknown): string {
  if (typeof error !== "object" || error === null) return "unknown error";
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  const code = "code" in error && typeof error.code === "string" ? ` (${error.code})` : "";
  return redactKeys(`${message || "unknown error"}${code}`);
}

/** The live voice's real connection, over a WebSocket. */
export function connectWebSocket(url: string, headers: Record<string, string>): LiveSocket {
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, { headers });
  } catch {
    // A key with a character no header can carry, e.g. pasted with a curly quote, throws here:
    // the session ends as one that couldn't connect, like any other key OpenAI can't take.
    const failed: LiveSocket = {
      send: () => {},
      close: () => {},
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    queueMicrotask(() => {
      failed.onerror?.(new Error("could not connect to OpenAI GPT-Live; check the API key"));
      failed.onclose?.();
    });
    return failed;
  }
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
