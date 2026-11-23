import { defined } from "../core/defined.js";
import type { Unsubscribe } from "../core/event-bus.js";
import type { DeviceListener } from "../core/providers.js";
import type { ActivityDetail } from "../server/activity.js";
import { createHearing, type Hearing, type Utterance } from "../voice/hearing.js";
import { createConductor } from "./conductor.js";
import { type Conversation, createConversation, type OpenedBy } from "./conversation.js";
import type { LiveVoiceParts } from "./live-voice-parts.js";
import { createNoticing } from "./notice.js";
import { createRoomSound } from "./room-sound.js";
import { createDucking } from "./talk-over.js";

/**
 * Varys's conversations, on every device it follows. "Hey Varys" opens one on the device that
 * heard it (see `createConversation`). With `ears`, Varys also pays attention without the wake
 * word: clear speech close to a device that sounds like it was meant for Varys opens one, and
 * when Varys can't tell, it asks "Was that for me?". The user talking over Varys turns it down,
 * and talking on over Claude's answer stops it. Whatever Varys hears and doesn't answer is
 * traced with the reason.
 */
export function createLiveVoice(parts: LiveVoiceParts): DeviceListener {
  const watched = new Set<string>();
  const conversations = new Map<string, Conversation>();
  const hearings = new Map<string, Hearing>();
  const maxMs = parts.maxMs ?? 10 * 60_000;
  const hardMaxMs = Math.max(maxMs, parts.hardMaxMs ?? 3 * maxMs);
  const now = parts.now ?? Date.now;
  const conductor = parts.conductor ?? createConductor();
  const speakingOn = (deviceId: string) => parts.speaking?.isSpeaking(deviceId) === true;
  /** Varys is talking or listening for an answer on the device, so speech there isn't for it. */
  const busy = (deviceId: string) => conductor.state(deviceId) !== "idle" || speakingOn(deviceId);

  /** In the log with transcripts shown, otherwise only in the trace. */
  const detail = (line: string, extra?: ActivityDetail) => {
    if (parts.showTranscripts) parts.log(line, extra);
    else parts.trace?.(line);
  };

  const duck = parts.speaking?.duck;
  const ducking =
    duck === undefined ? undefined : createDucking({ duck, isSpeaking: speakingOn, now });
  const quieter = parts.speaking?.quieter;
  const roomSound = quieter === undefined ? undefined : createRoomSound({ quieter, now });

  const noticing = createNoticing({
    ...defined({ transcribe: parts.transcribe, hearHere: parts.hearHere }),
    busy,
    speaking: speakingOn,
    ...defined({ saidAt: parts.saidAt, stopSpeaking: parts.stopSpeaking, saying: parts.saying }),
    canOpen: (deviceId) => watched.has(deviceId) && !conversations.has(deviceId),
    open,
    learn: (deviceId, utterance) => hearings.get(deviceId)?.learn(utterance),
    nameOf: parts.nameOf,
    detail,
    ...defined({ stayedQuiet: parts.stayedQuiet, trace: parts.trace }),
    now,
  });

  /**
   * Opens a conversation on the device. `openedBy` is speech heard without the wake word:
   * passed on as if heard in the conversation, or asked about first.
   */
  function open(deviceId: string, openedBy?: OpenedBy): void {
    if (parts.chime !== undefined && openedBy === undefined) {
      const chime = parts.chime;
      // In turn, like everything Varys says, so a greeting waiting to be said doesn't play over it.
      conductor
        .turn(deviceId, () =>
          parts.speakers.play(
            deviceId,
            (async function* () {
              yield chime;
            })(),
          ),
        )
        .catch(() => {});
    }
    parts.onOpen?.(deviceId);
    roomSound?.opened(deviceId);
    parts.log(
      openedBy === undefined
        ? `heard Hey Varys on ${parts.nameOf(deviceId)}, listening…`
        : `paying attention on ${parts.nameOf(deviceId)}, without the wake word…`,
      { kind: "heard" },
    );
    const conversation = createConversation({
      deviceId,
      live: parts,
      hearing: hearings.get(deviceId),
      ...defined({ openedBy }),
      conductor,
      maxMs,
      hardMaxMs,
      detail,
      now,
      onEnded: () => {
        if (conversations.get(deviceId) === conversation) conversations.delete(deviceId);
        noticing.closed(deviceId);
      },
    });
    conversations.set(deviceId, conversation);
  }

  const stopWaking = parts.wakeWord.onWake((wake) => {
    const { deviceId } = wake;
    if (watched.has(deviceId) && !busy(deviceId) && !conversations.has(deviceId)) {
      // "Hey Varys" is the user: Varys learns their voice from it, and hears them over the music.
      hearings.get(deviceId)?.vouch();
      roomSound?.mayTalk(deviceId, true);
      open(deviceId);
    }
  });

  /** An utterance the ears heard on the device, whoever it is for. */
  function heard(deviceId: string, utterance: Utterance): void {
    parts.onHeard?.(deviceId, utterance);
    if (utterance.voice === "user" && utterance.close) {
      parts.onUserSpoke?.(deviceId, utterance.startedAt);
    }
    if (conductor.mic(deviceId) === "answer") return;
    const conversation = conversations.get(deviceId);
    // Speech outside a conversation is checked once a pause ends it.
    if (conversation === undefined) void noticing.notice(deviceId, utterance);
    else conversation.heard(utterance);
  }

  return {
    label: "conversation",
    reset() {
      for (const conversation of conversations.values()) {
        conversation.close("the user asked to start fresh");
      }
    },
    inform(deviceId) {
      // Varys said something in another voice: the live voice keeps quiet rather than repeat it.
      conversations.get(deviceId)?.hush();
    },
    busy: (deviceId) => conversations.get(deviceId)?.busy() === true,
    ask(deviceId, question, signal, asked) {
      return conversations.get(deviceId)?.ask(question, signal, asked);
    },
    left(deviceId) {
      conversations.get(deviceId)?.left();
    },
    yourVoice(deviceId, since) {
      const hearing = hearings.get(deviceId);
      if (hearing === undefined || parts.voice?.ready() !== true) return undefined;
      const { heard, why } = hearing.userSince(since);
      return { you: heard, why };
    },
    watch(deviceId): Unsubscribe {
      watched.add(deviceId);
      const hearing =
        parts.ears === undefined
          ? undefined
          : createHearing(parts.ears(deviceId), (utterance) => heard(deviceId, utterance), now, {
              ...defined({ voice: parts.voice, trace: parts.trace }),
              ...(roomSound === undefined
                ? {}
                : { onMaybeUser: () => roomSound.mayTalk(deviceId, false) }),
            });
      if (hearing !== undefined) hearings.set(deviceId, hearing);
      const stopAudio = parts.microphones.onAudio(deviceId, (audio) => {
        hearing?.accept(audio);
        if (hearing !== undefined) {
          ducking?.heard(deviceId, hearing);
          roomSound?.heard(deviceId, hearing);
        }
        // An agent is hearing its answer here; that answer isn't meant for the conversation.
        if (conductor.mic(deviceId) === "answer") return;
        const conversation = conversations.get(deviceId);
        if (conversation === undefined) parts.wakeWord.accept(deviceId, audio);
        else conversation.microphone(audio);
      });
      return () => {
        watched.delete(deviceId);
        hearings.delete(deviceId);
        ducking?.forget(deviceId);
        roomSound?.forget(deviceId);
        stopAudio();
        parts.wakeWord.forget(deviceId);
        conversations.get(deviceId)?.close("the device disconnected");
      };
    },
    close() {
      stopWaking();
      for (const conversation of conversations.values()) conversation.close("Varys is stopping");
    },
  };
}
