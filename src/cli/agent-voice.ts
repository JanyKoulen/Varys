import type { Unsubscribe } from "../core/event-bus.js";
import type {
  AudioChunk,
  AudioSink,
  AudioSource,
  Delegate,
  Pcm16Mono16k,
  WakeWord,
} from "../core/providers.js";
import { traceBlock } from "../core/trace.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Speech } from "../voice/speech.js";
import type { DeviceListener } from "./app.js";
import type { Conductor } from "./conductor.js";
import { startFresh } from "./live-voice.js";

export interface AgentVoiceParts {
  microphones: AudioSource;
  speakers: AudioSink;
  speaking?: { isSpeaking(deviceId: string): boolean };
  wakeWord: WakeWord & {
    accept(deviceId: string, audio: Pcm16Mono16k): void;
    forget(deviceId: string): void;
  };
  /**
   * Hears the next thing said on the device: "" after `timeoutMs` without speech or once the
   * signal aborts. It ignores the device while Varys speaks there.
   */
  listen: (deviceId: string, timeoutMs: number, signal: AbortSignal) => Promise<string>;
  /**
   * Starts saying text on the device in Varys's one voice, sentence by sentence as it is
   * written, in turn with everything else said there.
   */
  startSpeech: (deviceId: string) => Speech;
  /**
   * Gives the agent the user's words, as heard, and resolves with its answer to say. An agent
   * that streams its answer also writes it to `onText` as it goes.
   */
  delegate: Delegate;
  conductor: Conductor;
  log: (line: string, detail?: ActivityDetail) => void;
  /** Gets the detail `log` leaves out while transcripts aren't shown, for the trace file. */
  trace?: (line: string) => void;
  nameOf: (deviceId: string) => string;
  showTranscripts: boolean;
  /** The conversation closes after this long without anyone speaking. */
  idleMs: number;
  /** Called when a conversation opens, before the user has said what they want. */
  onOpen?: (deviceId: string) => void;
  onClose?: (deviceId: string) => void;
  /** The user asked to start fresh, e.g. "clear the cache". Called once Varys confirmed it. */
  onStartFresh?: () => void;
  /** Played the moment the wake word is heard, so the user knows to talk. */
  chime?: AudioChunk;
  now?: () => number;
}

interface Conversation {
  ended: boolean;
  /** The listen in progress; aborted to start a fresh one, e.g. after Varys spoke. */
  listening: AbortController | undefined;
  /** What the user said that the agent hasn't had yet. */
  queue: string[];
  working: boolean;
  lastSaidAt: number | undefined;
  lastHeardAt: number | undefined;
  /** When Varys last answered or the conversation opened: what was heard since is unanswered. */
  answeredAt: number;
  leave: () => void;
}

/** A pause this long after the user stops still belongs to the same request. */
const settleMs = 500;
/**
 * How long past the quiet time speech that Varys never answers, such as a song playing in the
 * room, can hold a conversation open.
 */
const unansweredMs = 60_000;
const pollMs = 200;

/**
 * "Hey Varys" opens a conversation in which the coding agent itself answers. What the user
 * says is transcribed and handed to the agent word for word, and its answer is spoken as
 * written in Varys's one voice. Follow-ups need no wake word until nobody has spoken for a
 * while. The microphone is ignored while Varys speaks, so it never hears itself.
 */
export function createAgentVoice(parts: AgentVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const now = parts.now ?? Date.now;
  const conductor = parts.conductor;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** In the log with transcripts shown, otherwise only in the trace. */
  const detail = (line: string, extra?: ActivityDetail) => {
    if (parts.showTranscripts) parts.log(line, extra);
    else parts.trace?.(line);
  };

  const ago = (at: number | undefined) =>
    at === undefined ? "never" : `${Math.round((now() - at) / 1000)}s ago`;

  function end(deviceId: string, conversation: Conversation, reason: string): void {
    if (conversation.ended) return;
    conversation.ended = true;
    conversation.listening?.abort();
    if (conversations.get(deviceId) === conversation) conversations.delete(deviceId);
    conversation.leave();
    parts.log(
      `conversation ended (${reason}; Varys last spoke ${ago(conversation.lastSaidAt)}, the user ${ago(conversation.lastHeardAt)})`,
    );
    parts.onClose?.(deviceId);
  }

  /** Waits until Varys has said it, then listens again with the quiet time counted from there. */
  async function said(conversation: Conversation, speech: Speech): Promise<void> {
    await speech.done;
    conversation.lastSaidAt = now();
    conversation.listening?.abort();
  }

  async function say(deviceId: string, conversation: Conversation, text: string): Promise<void> {
    const speech = parts.startSpeech(deviceId);
    speech.end(text);
    await said(conversation, speech);
  }

  /** Hands what the user said to the agent, one request at a time, and says each answer. */
  async function work(deviceId: string, conversation: Conversation): Promise<void> {
    if (conversation.working) return;
    conversation.working = true;
    const working = conductor.enter(deviceId, "working");
    try {
      while (conversation.queue.length > 0 && !conversation.ended) {
        // The user may go on after a short pause; that is still the same request.
        await pause(settleMs);
        const words = conversation.queue.splice(0).join(" ");
        if (parts.onStartFresh !== undefined && startFresh.test(words)) {
          await say(deviceId, conversation, "Okay, starting fresh.");
          parts.onStartFresh();
          continue;
        }
        parts.log("handing a task to the agent…");
        detail(traceBlock("the user's words, as handed to the agent:", words));
        // The answer is said sentence by sentence while the agent is still writing it.
        const speech = parts.startSpeech(deviceId);
        const handedAt = now();
        let answer: string;
        try {
          answer = (
            await parts.delegate(words, (text) => {
              if (speech.said() === "" && text.trim() !== "") {
                parts.trace?.(
                  `the agent's first words after ${((now() - handedAt) / 1000).toFixed(1)}s`,
                );
              }
              speech.write(text);
            })
          ).trim();
        } catch (error) {
          parts.log(`the agent failed: ${(error as Error).message}`);
          answer = speech.said() === "" ? "Sorry, something went wrong there." : "";
        }
        if (conversation.ended) {
          speech.stop();
          return;
        }
        speech.end(answer);
        if (speech.said() === "") {
          detail("the agent had nothing to say");
          continue;
        }
        conversation.answeredAt = now();
        await said(conversation, speech);
      }
    } finally {
      conversation.working = false;
      working();
      conversation.listening?.abort();
    }
  }

  /** Listens for the user until the conversation goes quiet. */
  async function hear(deviceId: string, conversation: Conversation): Promise<void> {
    while (!conversation.ended) {
      // An agent's question is answered to that agent alone.
      if (conductor.state(deviceId) === "asking") {
        await pause(pollMs);
        continue;
      }
      const listening = new AbortController();
      conversation.listening = listening;
      const heard = (await parts.listen(deviceId, parts.idleMs, listening.signal)).trim();
      if (conversation.ended) return;
      if (listening.signal.aborted && heard === "") continue;
      if (heard === "") {
        // Quiet only counts while nothing else is going on.
        if (conversation.working || conductor.state(deviceId) !== "talking") continue;
        end(deviceId, conversation, `nobody spoke for ${Math.round(parts.idleMs / 1000)}s`);
        return;
      }
      if (conductor.state(deviceId) === "asking") continue;
      conversation.lastHeardAt = now();
      detail(`${parts.nameOf(deviceId)} heard: "${heard}"`, { kind: "heard" });
      if (!conversation.working && now() - conversation.answeredAt > parts.idleMs + unansweredMs) {
        end(
          deviceId,
          conversation,
          `Varys didn't answer what it heard for ${Math.round((now() - conversation.answeredAt) / 1000)}s, so it was likely music, TV or other people`,
        );
        return;
      }
      conversation.queue.push(heard);
      void work(deviceId, conversation);
    }
  }

  function open(deviceId: string): void {
    if (parts.chime !== undefined) {
      const chime = parts.chime;
      parts.speakers
        .play(
          deviceId,
          (async function* () {
            yield chime;
          })(),
        )
        .catch(() => {});
    }
    parts.log(`heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`, { kind: "heard" });
    parts.onOpen?.(deviceId);
    const conversation: Conversation = {
      ended: false,
      listening: undefined,
      queue: [],
      working: false,
      lastSaidAt: undefined,
      lastHeardAt: undefined,
      answeredAt: now(),
      leave: conductor.enter(deviceId, "talking"),
    };
    conversations.set(deviceId, conversation);
    parts.log(`conversation started on ${parts.nameOf(deviceId)}`);
    void hear(deviceId, conversation).catch((error: unknown) => {
      parts.log(`could not listen on ${parts.nameOf(deviceId)}: ${(error as Error).message}`);
      end(deviceId, conversation, "listening failed");
    });
  }

  // While an agent asks something, what is said is its answer, not for the conversation.
  const stopFollowing = conductor.onChange((deviceId, state) => {
    if (state === "asking") conversations.get(deviceId)?.listening?.abort();
  });

  const stopWaking = parts.wakeWord.onWake((wake) => {
    const busy =
      conductor.state(wake.deviceId) !== "idle" || parts.speaking?.isSpeaking(wake.deviceId);
    if (watched.has(wake.deviceId) && !busy && !conversations.has(wake.deviceId)) {
      open(wake.deviceId);
    }
  });

  const endAll = (reason: string) => {
    for (const [deviceId, conversation] of [...conversations]) end(deviceId, conversation, reason);
  };

  return {
    label: "agent conversation",
    reset() {
      endAll("the user asked to start fresh");
    },
    watch(deviceId): Unsubscribe {
      watched.add(deviceId);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        if (!conversations.has(deviceId)) parts.wakeWord.accept(deviceId, audio);
      });
      return () => {
        watched.delete(deviceId);
        stopAudio();
        parts.wakeWord.forget(deviceId);
        const conversation = conversations.get(deviceId);
        if (conversation !== undefined) end(deviceId, conversation, "the device disconnected");
      };
    },
    close() {
      stopWaking();
      stopFollowing();
      endAll("Varys is stopping");
    },
  };
}
