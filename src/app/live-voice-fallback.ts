import type {
  LiveTranscript,
  LiveVoiceParts,
  LiveVoiceSession,
} from "../conversation/live-voice-parts.js";

// Keeps conversations going when the live voice can't connect: they go on with speech-to-text on
// this computer, and the live voice is tried again a few minutes later.

type ConversationVoice = LiveVoiceParts["conversation"];

export interface LiveVoiceFallbackOptions {
  /** Says something on the device in Varys's voice. */
  tell: (deviceId: string, text: string) => void;
  log: (line: string) => void;
  /**
   * Shows in the terminal why the live voice went away, as `createVoiceDown` does. What it would
   * say is left unsaid: the user can go on talking, so Varys says that instead.
   */
  voiceDown?: (reason: string) => Promise<string | undefined>;
  /** How long to hear on this computer before trying the live voice again. */
  retryAfterMs?: number;
  now?: () => number;
}

/** Endings that say the live voice can't be used right now, rather than that a talk is over. */
const downReasons = new Set([
  "could_not_connect",
  "key_rejected",
  "out_of_credit",
  "connection_lost",
]);
/**
 * What Varys says as it switches: why, when it is something the user can do something about,
 * since a key OpenAI turned down or an account out of credit won't come right by itself.
 */
function switchLine(reason: string): string {
  const why =
    reason === "key_rejected"
      ? "OpenAI turned down my key"
      : reason === "out_of_credit"
        ? "the OpenAI account is out of credit"
        : reason === "connection_lost"
          ? "I lost my connection to OpenAI"
          : "my live voice isn't working";
  const first = why.charAt(0).toUpperCase() + why.slice(1);
  return `${first}, so I'm listening on this computer for now. Go ahead.`;
}

/**
 * Conversations that go on when the live voice can't: when it can't connect, its connection
 * drops or OpenAI turns it down, the conversation goes on with speech-to-text on this computer,
 * the way Varys talks without an OpenAI key, and Varys says so once. Unless the connection only
 * dropped, later conversations start that way at once, until the live voice is tried again a few
 * minutes on, as the cloud voice falls back to the local one (voice-fallback.ts).
 */
export function withLiveVoiceFallback(
  primary: ConversationVoice,
  fallback: ConversationVoice,
  options: LiveVoiceFallbackOptions,
): ConversationVoice {
  const now = options.now ?? Date.now;
  const retryAfterMs = options.retryAfterMs ?? 5 * 60_000;
  let fallbackUntil = 0;

  return {
    start(profile, handOff, deviceId) {
      if (now() < fallbackUntil) return fallback.start(profile, handOff, deviceId);
      const first = primary.start(profile, handOff, deviceId);
      let current = first;
      let closed = false;
      const handlers = new Set<(update: LiveTranscript) => void>();
      const emit = (update: LiveTranscript) => {
        for (const handler of [...handlers]) handler(update);
      };
      let resolveEnded = () => {};
      const ended = new Promise<void>((resolve) => {
        resolveEnded = resolve;
      });

      const goLocal = (reason: string) => {
        void options.voiceDown?.(reason).catch(() => undefined);
        // A connection that worked and then dropped is most often a blip: the next
        // conversation tries the live voice again at once.
        if (reason === "connection_lost") {
          options.log("Hearing you on this computer for the rest of this conversation.");
        } else {
          fallbackUntil = now() + retryAfterMs;
          options.log(
            `Hearing you on this computer until the live voice works again; trying it again in ${Math.round(retryAfterMs / 60_000)} minutes.`,
          );
        }
        current = fallback.start(profile, handOff, deviceId);
        current.onTranscript(emit);
        void current.ended.then(resolveEnded);
        options.tell(deviceId, switchLine(reason));
      };

      first.onTranscript(emit);
      void first.ended.then(() => {
        const reason = first.endReason;
        if (!closed && reason !== undefined && downReasons.has(reason)) goLocal(reason);
        else resolveEnded();
      });

      return {
        ended,
        get endReason() {
          return current.endReason;
        },
        sendAudio: (samples) => current.sendAudio(samples),
        onTranscript(handler) {
          handlers.add(handler);
          return () => {
            handlers.delete(handler);
          };
        },
        inform: (text) => current.inform?.(text),
        // Only a voice that hears words takes them as words; the live voice is sent audio.
        ...(first.hear === undefined ? {} : { hear: (words: string) => current.hear?.(words) }),
        forget: () => current.forget?.(),
        async close() {
          closed = true;
          await current.close();
          await ended;
        },
      } satisfies LiveVoiceSession;
    },
  };
}
