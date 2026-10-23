import type { HandOff } from "../core/providers.js";
import type { Speech } from "../voice/speech.js";
import type { Conductor } from "./conductor.js";
import type { LiveTranscript, LiveVoiceSession } from "./live-voice.js";

export interface LocalVoiceParts {
  /**
   * Hears the next thing said on the device: "" after `timeoutMs` without speech or once the
   * signal aborts. It ignores the device while Varys speaks there.
   */
  listen: (deviceId: string, timeoutMs: number, signal: AbortSignal) => Promise<string>;
  /** Says Varys's own reply on the device, in turn with everything else said there. */
  startSpeech: (deviceId: string) => Speech;
  conductor: Conductor;
}

/** A pause this long after the user stops still belongs to the same request. */
const settleMs = 500;
const listenMs = 30_000;
const pollMs = 200;

/**
 * The conversation's voice without an OpenAI key: speech-to-text hears each thing the user
 * says and hands it on, and Varys's replies are spoken with text-to-speech. There is no instant
 * reply, so Claude's answer is the first thing heard. Everything after the hand-off is the same
 * path as with the live voice.
 */
export function createLocalVoice(parts: LocalVoiceParts) {
  return {
    start(_profile: unknown, handOff: HandOff, deviceId: string): LiveVoiceSession {
      const handlers = new Set<(update: LiveTranscript) => void>();
      const stopping = new AbortController();
      let listening: AbortController | undefined;
      let endReason: string | undefined;
      let resolveEnded = () => {};
      const ended = new Promise<void>((resolve) => {
        resolveEnded = resolve;
      });
      const queue: string[] = [];
      let working = false;
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      const finish = (reason: string) => {
        if (endReason !== undefined) return;
        endReason = reason;
        stopping.abort();
        listening?.abort();
        stopFollowing();
        resolveEnded();
      };

      const emit = (update: LiveTranscript) => {
        for (const handler of [...handlers]) handler(update);
      };

      /** Hands on what the user said, one request at a time, and says each reply. */
      const work = async () => {
        if (working) return;
        working = true;
        try {
          while (queue.length > 0 && endReason === undefined) {
            // The user may go on after a short pause; that is still the same request.
            await pause(settleMs);
            const words = queue.splice(0).join(" ");
            const result = await handOff(words).catch(() => ({
              say: "Sorry, something went wrong there.",
            }));
            const say = result.say.trim();
            if (say === "" || endReason !== undefined) continue;
            emit({ speaker: "assistant", text: say });
            const speech = parts.startSpeech(deviceId);
            speech.end(say);
            await speech.done;
          }
        } finally {
          working = false;
        }
      };

      const hear = async () => {
        while (endReason === undefined) {
          // An agent's question is answered to that agent alone.
          if (parts.conductor.state(deviceId) === "asking") {
            await pause(pollMs);
            continue;
          }
          listening = new AbortController();
          const signal = AbortSignal.any([listening.signal, stopping.signal]);
          const heard = (await parts.listen(deviceId, listenMs, signal)).trim();
          if (endReason !== undefined) return;
          if (heard === "" || parts.conductor.state(deviceId) === "asking") continue;
          emit({ speaker: "user", text: heard });
          queue.push(heard);
          void work();
        }
      };

      // While an agent asks something, what is said is its answer, not for the conversation.
      const stopFollowing = parts.conductor.onChange((id, state) => {
        if (id === deviceId && state === "asking") listening?.abort();
      });
      void hear().catch(() => finish("listening_failed"));

      return {
        sendAudio() {},
        hear(words) {
          if (endReason !== undefined || words.trim() === "") return;
          emit({ speaker: "user", text: words });
          queue.push(words);
          void work();
        },
        onTranscript(handler) {
          handlers.add(handler);
          return () => {
            handlers.delete(handler);
          };
        },
        ended,
        get endReason() {
          return endReason;
        },
        async close() {
          finish("close_requested");
        },
      };
    },
  };
}
