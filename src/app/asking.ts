import type { AgentRegistry } from "../chats/agent-registry.js";
import type { ControlHandlers } from "../control/control-server.js";
import { maxSayMs } from "../conversation/agent-question.js";
import type { Conductor } from "../conversation/conductor.js";
import { type ConversationLog, speakerName } from "../conversation/conversation-log.js";
import type { UserSaid } from "../core/events.js";
import type { DeviceListener } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";
import type { RecentEvents } from "../memory/recent-events.js";
import type { ActivityDetail } from "../server/activity.js";
import type { Speaking } from "./speaking.js";

// An agent's question asked out loud (`varys ask`, an approval): Varys says it on the device
// and the next thing said there is the answer, not a new request.

export interface AskingParts {
  listeners: readonly Pick<DeviceListener, "ask" | "yourVoice">[];
  conductor: Pick<Conductor, "turn" | "enter">;
  agents: Pick<AgentRegistry, "spoke">;
  conversation: Pick<ConversationLog, "add">;
  recent: Pick<RecentEvents, "recordSpoken">;
  sayNow: Speaking["sayNow"];
  /** The device that speaks for `deviceId`, where the question is said and the answer heard. */
  speakerFor: (deviceId: string | undefined) => string | undefined;
  /** Hears the answer to an agent's spoken question, without the wake word. */
  listenForAnswer?:
    | ((deviceId: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>)
    | undefined;
  /** Show what was heard in the log. */
  showTranscripts: boolean;
  nameOf: (deviceId: string) => string;
  log: (line: string, detail?: ActivityDetail) => void;
  now?: () => number;
}

export interface Asking {
  ask: ControlHandlers["ask"];
  /** The user said something: true if it answers a question asked on that device. */
  answer(event: UserSaid): boolean;
  /** Varys is stopping: every question still asked gets no answer. */
  stop(): void;
}

interface PendingAsk {
  deviceId: string | undefined;
  /** Where the question is spoken and the answer heard. */
  target?: string | undefined;
  resolve: (answer: string) => void;
}

/** Time to transcribe an answer that was still being spoken when the window closed. */
const answerGraceMs = 10_000;
/**
 * How long an open conversation may take to ask: it finishes what it is saying first, and gives
 * up after `maxSayMs`, so the question can still be asked aloud.
 */
const askInConversationMs = maxSayMs + 10_000;

export function createAsking(parts: AskingParts): Asking {
  const { log } = parts;
  const now = parts.now ?? Date.now;

  /**
   * The answer, or "" when it had to be in the user's voice and wasn't, e.g. a TV saying "yes".
   * Left as it is where Varys can't tell: it doesn't know the voice yet, or doesn't hear there.
   */
  const fromYou = (text: string, target: string | undefined, since: number): string => {
    if (text === "" || target === undefined) return text;
    const voice = parts.listeners.reduce<ReturnType<NonNullable<DeviceListener["yourVoice"]>>>(
      (sofar, listener) => sofar ?? listener.yourVoice?.(target, since),
      undefined,
    );
    if (voice === undefined || voice.you) return text;
    log(`heard "${text}" on ${parts.nameOf(target)}, but ${voice.why}, so it doesn't count`);
    return "";
  };
  const pendingAsks: PendingAsk[] = [];
  const stopAsking = new AbortController();

  async function askNow(
    question: string,
    { deviceId, from, exact, yours, timeoutMs, signal }: Parameters<ControlHandlers["ask"]>[1],
    target: string | undefined,
  ): Promise<string> {
    if (signal?.aborted === true || stopAsking.signal.aborted) return "";
    /** What is said from here on may be the answer. */
    let since = now();
    const listening = new AbortController();
    let settle: (answer: string) => void = () => {};
    const answer = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const ask: PendingAsk = { deviceId, target, resolve: (text) => finish(text) };
    let leave = (_lingerMs?: number) => {};
    const stop = () => finish("");
    const finish = (heard: string) => {
      const text = yours === true ? fromYou(heard, target, since) : heard;
      const index = pendingAsks.indexOf(ask);
      if (index !== -1) {
        pendingAsks.splice(index, 1);
      }
      listening.abort();
      leave();
      stopAsking.signal.removeEventListener("abort", stop);
      settle(text);
    };
    signal?.addEventListener("abort", () => finish(""), { once: true });
    stopAsking.signal.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** No answer within `ms` from now is no answer. */
    const giveUpIn = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(""), ms);
      timer.unref?.();
    };
    let asked = false;
    // The answer window starts once the conversation has said the question.
    const askedLive = () => {
      if (asked || listening.signal.aborted) return;
      asked = true;
      since = now();
      giveUpIn(timeoutMs + answerGraceMs);
    };
    const spoken = from === undefined ? question : `${from} asks: ${question}`;
    const live =
      target === undefined
        ? undefined
        : parts.listeners.reduce<Promise<string | undefined> | undefined>(
            (sofar, listener) =>
              sofar ?? listener.ask?.(target, spoken, listening.signal, askedLive),
            undefined,
          );
    if (live !== undefined) {
      if (!asked) giveUpIn(askInConversationMs);
      const text = await Promise.race([live.catch(() => ""), answer]);
      clearTimeout(timer);
      if (text !== undefined) {
        // The conversation marks the device as asking and logs the words it actually says.
        parts.recent.recordSpoken(spoken);
        if (text !== "" && parts.showTranscripts) {
          log(`${parts.nameOf(target ?? "")} answered: "${text}"`, { kind: "heard" });
        }
        finish(text);
        return answer;
      }
      // Already over, e.g. the asker hung up while the conversation was connecting.
      if (listening.signal.aborted) return answer;
      // The conversation couldn't ask after all; ask aloud instead.
    }
    pendingAsks.push(ask);
    // From the question on, what is said there is the answer, not for the conversation.
    if (target !== undefined) leave = parts.conductor.enter(target, "asking", { mic: "answer" });
    await parts.sayNow(spoken, target, { exact: exact === true });
    since = now();
    // The answer window starts once the question has been heard.
    const hearing = parts.listenForAnswer !== undefined && target !== undefined;
    giveUpIn(timeoutMs + (hearing ? answerGraceMs : 0));
    // The next thing said on that device is the answer, so it goes back to the agent that
    // asked, even during a live conversation, where no wake word starts a command.
    if (parts.listenForAnswer !== undefined && target !== undefined) {
      parts.listenForAnswer(target, timeoutMs, listening.signal).then(
        (text) => {
          if (text !== "" && parts.showTranscripts) {
            log(`${parts.nameOf(target)} answered: "${text}"`, { kind: "heard" });
          }
          finish(text);
        },
        (error: unknown) => {
          log(`could not hear the answer: ${errorMessage(error)}`);
          finish("");
        },
      );
    }
    const result = await answer;
    clearTimeout(timer);
    return result;
  }

  return {
    ask(question, options) {
      if (options.agent !== undefined) parts.agents.spoke(options.agent);
      const asker = options.from ?? options.agent?.name;
      parts.conversation.add(asker === undefined ? "varys" : speakerName(asker), question, "asked");
      // Listen where the question was spoken, even if another device is used meanwhile.
      const target = parts.speakerFor(options.deviceId);
      // A question is a turn that lasts until it is answered, so one answer can't settle two
      // questions and nothing else is said between a question and its answer.
      return parts.conductor
        .turn(target, () => askNow(question, options, target))
        .then((answer) => {
          parts.conversation.add("you", answer);
          return answer;
        });
    },

    answer(event) {
      // Only an answer heard where the question was asked; anything else is a new request.
      const index = pendingAsks.findIndex((ask) => {
        const where = ask.target ?? ask.deviceId;
        return where === undefined || where === event.deviceId;
      });
      if (index === -1) {
        return false;
      }
      const [ask] = pendingAsks.splice(index, 1);
      ask?.resolve(event.transcript);
      return true;
    },

    stop() {
      stopAsking.abort();
    },
  };
}
