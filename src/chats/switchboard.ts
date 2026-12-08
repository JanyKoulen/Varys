import type { AgentKind } from "../agents/kind.js";
import { findSessionAgent } from "../agents/kinds.js";
import { type InboxResult, inboxMessage } from "../agents/session-inbox.js";

import { clockTime } from "../core/clock.js";
import { withoutLeadIn } from "../voice/phrases.js";
import type { AgentInfo, AgentRegistry, AgentStatus } from "./agent-registry.js";
import type { JudgedLine, Moment } from "./moment-judge.js";
import type { OnScreen } from "./on-screen.js";
import {
  backToVarys,
  bundle,
  describe,
  doneLine,
  handBackNote,
  headline,
  messageOf,
  noneFits,
  type Passed,
  sentence,
  spokenName,
  spokenPassed,
  unreachable,
} from "./switchboard-words.js";

// The switchboard between the user and their own agent sessions (the Claude Code or Codex chats
// they opened, which Varys knows from their hooks). It passes what the user says to the right
// session, says out loud what a session answers or asks when the user isn't looking at it, and
// decides how soon: an answer to the user now, progress at the next pause, the rest when they ask.

/** What Varys says for a session whose question waits in its chat, after its name. */
const waitingQuestionLine = "I have a question for you, waiting in the chat.";

/**
 * How soon an agent's words reach the user:
 *
 * - reply: an answer to something the user said; spoken in turn, with the agent's name, once
 *   the answer to what the user asked since is said.
 * - update: progress nobody asked for; waits for a pause and is said together with others.
 * - fyi: kept until the user checks on the agents.
 */
export type Urgency = "reply" | "update" | "fyi";

/**
 * What became of an agent's line: said, or kept until Varys is done talking with the user, for
 * the next pause, for someone to come back into view, for the user to check on the agents, or
 * for them to next walk in.
 */
export type Delivered = "said" | "busy" | "pause" | "away" | "asked" | "back";

/** Who talked: the user, or someone Varys can't tell from them. */
export type Talker = "user" | "someone";

/**
 * Who talked lately, from whether it was in the user's voice (undefined while Varys doesn't know
 * it) and how long ago any speech was heard: other voices count only until Varys knows the user's.
 */
export function whoTalked(
  voice: { you: boolean } | undefined,
  speechAgoMs: number | undefined,
  lately: number,
): Talker | undefined {
  if (voice !== undefined) return voice.you ? "user" : undefined;
  return speechAgoMs !== undefined && speechAgoMs < lately ? "someone" : undefined;
}

export interface SwitchboardParts {
  agents: AgentRegistry;
  /** The agents Varys works with, config.json's too: what each one's sessions are told. */
  kinds?: readonly AgentKind[];
  /** Writes a message to a session's inbox socket; `words` are what the user said, for the view. */
  send: (socket: string, text: string, words: string) => Promise<InboxResult>;
  /** Says it in turn on the device, as the app's speech queue does. */
  speak: (text: string, deviceId?: string) => Promise<void>;
  /**
   * True while the device is talking to the user or waiting on them: updates wait, and replies
   * too, so the answer to what the user just asked comes first.
   */
  busy: (deviceId?: string) => boolean;
  /**
   * True while a voice conversation is open on the device: the user is listening to Varys, so
   * a turn of a session they opened is said when it ends, however short.
   */
  talking?: (deviceId?: string) => boolean;
  /**
   * Who talked in the device's place a moment ago, so a line nobody asked for doesn't cut into
   * the user talking: the user, in their voice, or someone Varys can't tell from them. Undefined
   * for nobody, only other voices such as a TV once Varys knows the user's, or a place it can't
   * hear.
   */
  heard?: (deviceId?: string) => Talker | undefined;
  /**
   * Whether the user sees a session's answer on screen as its turn ends: its window in front and
   * them facing it. Undefined when Varys can't tell, and the turn's length decides.
   */
  sees?: (agent: AgentStatus) => Promise<OnScreen | undefined>;
  /**
   * When the user hears a line a chat says unasked: now, when they next walk in, or when they
   * check in. Varys General decides, from the profile and the moment. Undefined (no judge, or it
   * failed) says it as the chat marked it.
   */
  judge?: (line: JudgedLine) => Promise<Moment | undefined>;
  /**
   * Asks a chat's question out loud and resolves with the spoken answer ("" for none): how a
   * question kept while nobody was here is asked once they are back.
   */
  ask?: (agent: AgentStatus, question: string) => Promise<string>;
  /**
   * Says news of a chat that waits on the user and offers to bring that chat up, then acts on
   * their answer. Undefined: the news is only said.
   */
  offer?: (agent: AgentInfo, news: string, deviceId?: string) => Promise<void>;
  log: (line: string) => void;
  /** How long updates gather before they are said together. */
  bundleMs?: number;
  /** How often a waiting bundle checks whether the user is free. */
  retryMs?: number;
  /** How long a session's answer to the user's words is still said when it comes. */
  answerMs?: number;
  /** How long a reply waits at most for the user to be free. */
  replyWaitMs?: number;
  /**
   * A turn of a session the user opened that ran this long is said when it ends: the user has
   * likely left its screen by then.
   */
  longTurnMs?: number;
  /** How long updates wait at most while someone talks whom Varys can't tell from the user. */
  unsureWaitMs?: number;
  now?: () => number;
}

/**
 * Varys's side of talking to several agents through one voice: what the user says to an agent
 * goes straight to it without a run of the voice agent, and what agents say is spoken in turn,
 * with their names, at a moment that suits the user.
 */
export interface Switchboard {
  /**
   * While the user talks with one session directly, what they say goes straight to it, and
   * "back to Varys" ends that. Resolves with Varys's reply, word for word ("" for none), or
   * undefined when they talk with no session.
   */
  direct(words: string): Promise<string | undefined>;
  /**
   * Passes the user's words to the session `to` names, e.g. typed with `varys tell`. With
   * `talk`, what they say next goes straight to it too, until "back to Varys"; `text` may then
   * be empty. `by` names who passed them on when the user didn't say them, e.g. a routine's run.
   * Resolves with what happened, in a sentence for the user.
   */
  tell(text: string, to?: string, talk?: boolean, by?: string): Promise<string>;
  /** Passes words to this session's inbox; its answer is said when it comes. */
  tellAgent(agent: AgentStatus, text: string): Promise<Passed>;
  /**
   * A session finished a turn, with its last message. When it was answering something the user
   * told it, or Varys started it for them, its headline is said; when the user doesn't see it on
   * screen, its outcome is said at the next pause. The rest stays in the chat. Resolves with whether anything was said.
   */
  finished(
    agent: AgentStatus,
    reply: string | undefined,
    turn?: { handedBack?: boolean },
  ): Promise<boolean>;
  /**
   * A session the user opened ends a turn they started at its screen, and they didn't see it
   * end and haven't heard it: resolves with a note that hands the turn back once, so the
   * session tells them itself, asks what it needs, or lets it wait. Undefined when they saw it,
   * heard it, or Varys says it for them (an answer to their words). The turn that goes on
   * then ends with `finished(…, { handedBack: true })`, and nothing more is said for it.
   */
  handBack(agent: AgentStatus): Promise<string | undefined>;
  /**
   * A session the user opened has waited a while for them after its turn (Claude Code's
   * idle_prompt), so they didn't see it end: its outcome is said at the next pause, unless it
   * already was. Resolves with whether it was.
   */
  unanswered(agent: AgentStatus): Promise<boolean>;
  /**
   * A session asked the user a question in its chat and waits for the answer, which no hook
   * says out loud: unless the user sees that chat on screen, they hear that it asks, when
   * Varys General judges the moment right. Resolves with whether it was said or kept.
   */
  waitsForAnswer(agent: AgentStatus): Promise<boolean>;
  /**
   * Varys started a session for the user's words, known by its session id or the start of it
   * (Claude Code's short id). When its turn ends, its outcome is said at once in a line or two,
   * and the detail stays in the chat for the user to read.
   */
  expectOutcome(session: string): void;
  /**
   * The session whose answer to the user's words was said last, what it said, when, and whether
   * it ended on a question: what the user says next is then likely their reply to it.
   */
  lastAnswer(): LastAnswer | undefined;
  /** An agent said something out loud. Resolves once it is said, or kept for later, with which. */
  deliver(agent: AgentInfo, text: string, urgency: Urgency, deviceId?: string): Promise<Delivered>;
  /** The camera saw someone come in, or saw the room empty. */
  presence(present: boolean): void;
  /** The conversation closed, which ends talking to one agent. */
  conversationEnded(): void;
  /** The agent the user is talking to directly, if any. */
  focus(): string | undefined;
  /**
   * A chat asks the user something while nobody is here to answer: Varys keeps the question,
   * asks it once they are back, and passes their answer to the chat as a new message. False
   * when it can't (someone is here, or the chat takes no messages), and it is asked now.
   */
  keepQuestion(agent: AgentStatus, question: string): boolean;
  /**
   * A chat's question went unanswered out loud: what the user says next, for a little while,
   * goes to that chat as their answer.
   */
  awaitAnswer(agent: AgentStatus, question: string): void;
  /**
   * What chats said that is kept for when the user checks in or walks in, and news that came
   * while they talk with Varys, for Varys General's background: "what's new?" hears the first,
   * and the conversation brings up the second at a natural moment. Each line once; "" when
   * nothing new is kept.
   */
  heldNote(): string;
  stop(): void;
}

/** What a session said to the user last, out loud. */
export interface LastAnswer {
  agent: AgentStatus;
  text: string;
  at: number;
  question: boolean;
}

/** A question a chat asked while nobody was here, asked once the user is back. */
interface KeptQuestion {
  agent: AgentStatus;
  text: string;
  /** When the chat asked it. */
  at: number;
}

interface Message {
  agent: AgentInfo;
  text: string;
  deviceId: string | undefined;
  /** When the chat said it. */
  at: number;
  /**
   * Whether it no longer holds when it would be said, after waiting: a session's question it
   * has stopped waiting on.
   */
  stale?: () => boolean;
}

/** The lines still worth saying. */
const current = (messages: readonly Message[]) =>
  messages.filter((message) => message.stale?.() !== true);

const maxKept = 20;
/** How long a session Varys started is waited on to say its outcome: long work takes a while. */
const startedMs = 12 * 3_600_000;
/** How often what is kept for sessions that ended long ago is let go. */
const forgetEveryMs = 3_600_000;
/** How long Varys takes at most to tell whether the user saw a turn end, for a Stop hook. */
const handBackWaitMs = 2500;

export function createSwitchboard(parts: SwitchboardParts): Switchboard {
  const bundleMs = parts.bundleMs ?? 4000;
  const retryMs = parts.retryMs ?? 1000;
  const answerMs = parts.answerMs ?? 30 * 60_000;
  const replyWaitMs = parts.replyWaitMs ?? 2 * 60_000;
  const longTurnMs = parts.longTurnMs ?? 60_000;
  const unsureWaitMs = parts.unsureWaitMs ?? 3 * 60_000;
  /**
   * When each session last gave the user an answer out loud through Varys, by id: a line said
   * as a reply. Progress said as an update or kept as an fyi isn't its outcome, which is still
   * said when its turn ends.
   */
  const answeredAloud = new Map<string, number>();
  /** Each session's last message, from the end of its turn, by id. */
  const lastReply = new Map<string, string | undefined>();
  /** The turn, by when it started, whose outcome the user has heard, by session id. */
  const told = new Map<string, number>();
  /** Sessions Varys started for the user's words, whose outcome is said: by session id or its start, and when. */
  const expected = new Map<string, number>();
  /** The last answer to the user's words that was said, and when it started. */
  let answered: LastAnswer | undefined;
  const answer = async (agent: AgentStatus, text: string) => {
    await whenFree(undefined);
    const at = now();
    await deliver(agent, text, "reply");
    answered = { agent, text, at, question: /\?["')\]]*\s*$/.test(text) };
  };
  /**
   * Resolves once the user is free for a reply: Varys isn't working on, saying or waiting on the
   * answer to something they asked meanwhile, which comes first. At most `replyWaitMs`.
   */
  const whenFree = async (deviceId: string | undefined) => {
    const until = now() + replyWaitMs;
    while (parts.busy(deviceId) && now() < until) {
      await new Promise<void>((resolve) => {
        const wait = setTimeout(resolve, retryMs);
        wait.unref?.();
      });
    }
  };
  /**
   * When each session last gave the user an answer out loud itself, with say as a reply, by id:
   * not Varys reading its reply for it.
   */
  const saidItself = new Map<string, number>();
  /** Whether a session gave the user an answer out loud itself since `at`. */
  const saidSince = (agent: AgentStatus, at: number) => {
    const said = saidItself.get(agent.id);
    return said !== undefined && said >= at;
  };
  /** Turns handed back to their session, by session id: when each started. */
  const handedBack = new Map<string, number>();
  /**
   * Whether the user missed the end of a turn they started at a session's screen: undefined
   * when they see it there, its window in front and them facing it. Where Varys can't tell, a
   * long turn counts as missed, as they have likely walked away, and any turn while they talk
   * with Varys, as they listen rather than read.
   */
  const missed = async (agent: AgentStatus): Promise<{ why?: string } | undefined> => {
    const since = agent.workingSince;
    if (since === undefined) return undefined;
    const screen = await parts.sees?.(agent).catch(() => undefined);
    if (screen?.sees === true) {
      parts.log(`didn't say ${agent.name}'s answer: ${screen.why}`);
      return undefined;
    }
    if (screen === undefined && now() - since < longTurnMs && parts.talking?.() !== true) {
      return undefined;
    }
    return screen === undefined ? {} : { why: screen.why };
  };
  /** Whether Varys says this session's answer itself, as one to the user's own words. */
  const answersFor = (agent: AgentStatus) => {
    const at = asked.get(agent.id);
    if (at !== undefined && now() - at <= answerMs) return true;
    return [...expected].some(
      ([session, at]) => now() - at <= startedMs && agent.sessionId?.startsWith(session) === true,
    );
  };
  /** Says a session's outcome once per turn; false when it already reached the user. */
  const tellOutcome = async (agent: AgentStatus): Promise<boolean> => {
    const since = agent.workingSince;
    if (since === undefined || told.get(agent.id) === since) return false;
    const answeredAt = answeredAloud.get(agent.id);
    if (answeredAt !== undefined && answeredAt >= since) return false;
    told.set(agent.id, since);
    await judged(agent, doneLine(lastReply.get(agent.id)), "update");
    return true;
  };
  const now = parts.now ?? Date.now;
  /** Updates waiting for a pause, and anything said while nobody was in the room. */
  const waiting: Message[] = [];
  /**
   * Updates that came while the user talks with Varys: Claude mentions them there at a natural
   * moment, rather than Varys cutting in between their sentences.
   */
  const toMention: Message[] = [];
  const kept: Message[] = [];
  /** Lines kept until the user next walks in. */
  const untilBack: Message[] = [];
  /** Questions chats asked while nobody was here, asked once the user is back. */
  const questions: KeptQuestion[] = [];
  /** Kept lines Varys General has been given, so each goes into its background once. */
  const given = new WeakSet<object>();
  /** Sessions the user told something, by id, and when: their next answer is said. */
  const asked = new Map<string, number>();
  /** The session the user talks with directly, until "back to Varys". */
  let focused: string | undefined;
  let away = false;
  let timer: NodeJS.Timeout | undefined;

  /**
   * Lets go of what is kept for sessions the registry no longer knows, ended a while ago:
   * Varys runs for days, and each session's last reply would otherwise stay.
   */
  let forgotAt = Number.NEGATIVE_INFINITY;
  const forgetEnded = () => {
    if (now() - forgotAt < forgetEveryMs) return;
    forgotAt = now();
    for (const byId of [answeredAloud, lastReply, told, saidItself, handedBack, asked]) {
      for (const id of byId.keys()) {
        if (parts.agents.get(id) === undefined) byId.delete(id);
      }
    }
  };

  const keep = (list: Message[], message: Message) => {
    list.push(message);
    if (list.length > maxKept) list.shift();
  };

  const focusedAgent = () => {
    if (focused === undefined) return undefined;
    const agent = parts.agents.list().find((entry) => entry.id === focused);
    if (agent === undefined || agent.socket === undefined) {
      parts.log(`stopped talking to ${agent?.name ?? "the agent"}: it can't take messages now`);
      focused = undefined;
      return undefined;
    }
    return agent;
  };

  const schedule = (ms: number) => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      flush();
    }, ms);
    timer.unref?.();
  };

  /** Whether talking in the place holds back its waiting updates. */
  const holds = (deviceId: string | undefined) => {
    const talker = parts.heard?.(deviceId);
    if (talker !== "someone") return talker === "user";
    const oldest = Math.min(
      ...waiting.filter((message) => message.deviceId === deviceId).map((message) => message.at),
    );
    return now() - oldest < unsureWaitMs;
  };

  /** Says the waiting updates, each place's together and in that place, once free and quiet. */
  const flush = (preface = "") => {
    if (waiting.length === 0 || away) return;
    for (const deviceId of new Set(waiting.map((message) => message.deviceId))) {
      // The user talks with Varys there: the conversation brings it up, once they've had their
      // answer. Someone walking back in hears what they missed at once.
      if (preface === "" && parts.talking?.(deviceId) === true) {
        for (const message of waiting.filter((each) => each.deviceId === deviceId)) {
          waiting.splice(waiting.indexOf(message), 1);
          keep(toMention, message);
          parts.log(`kept ${message.agent.name}'s line for the conversation: "${message.text}"`);
        }
        continue;
      }
      // Waits while the user talks with Varys, or talks in the room; for a voice Varys can't
      // tell from theirs, only a few minutes. Someone walking back in hears what they missed at
      // once.
      if (preface === "" && (parts.busy(deviceId) || holds(deviceId))) {
        schedule(retryMs);
        continue;
      }
      const messages = waiting.filter((message) => message.deviceId === deviceId);
      for (const message of messages) waiting.splice(waiting.indexOf(message), 1);
      const still = current(messages);
      const first = still[0];
      if (first === undefined) continue;
      const text = `${preface}${bundle(still)}`;
      // One chat waits on the user: the next step is offered with it, in the quiet it found.
      const offer =
        preface === "" &&
        still.every((message) => message.agent.id === first.agent.id) &&
        still.some((message) => message.stale !== undefined)
          ? parts.offer
          : undefined;
      void (offer === undefined ? parts.speak(text, deviceId) : offer(first.agent, text, deviceId));
    }
  };

  /**
   * Writes the words to the session's inbox, so they reach it as the user's request, or as one
   * `by` passed on.
   */
  const sendTo = async (agent: AgentStatus, text: string, by?: string): Promise<Passed> => {
    if (agent.socket === undefined) return { result: "deaf", agent };
    const note = findSessionAgent(agent.harness, parts.kinds)?.messageNote;
    const sent = await parts.send(agent.socket, inboxMessage(text, { by, note }), text);
    if (!sent.sent) {
      parts.log(
        sent.reason === "gone"
          ? `${agent.name} isn't open any more: "${text}"`
          : `couldn't pass a message to ${agent.name} (${sent.error}): "${text}"`,
      );
      return sent.reason === "gone"
        ? { result: "gone", agent }
        : { result: "failed", agent, error: sent.error };
    }
    parts.agents.spoke(agent);
    asked.set(agent.id, now());
    parts.log(`passed a message to ${agent.name}: "${text}"`);
    return { result: "sent", agent };
  };

  /**
   * Passes `text` to the one session `to` names; with no text, only finds it. Never guesses
   * between sessions: with several, the user says which.
   */
  const pass = async (text: string, to: string | undefined, by?: string): Promise<Passed> => {
    const message = messageOf(text);
    const found = parts.agents.match(to);
    if (found.length === 0) {
      parts.log(`no open agent session is called ${to ?? "that"}: "${message}"`);
      if (to === undefined || to.trim() === "") return { result: "none" };
      const ended = parts.agents.ended(to);
      return {
        result: "none",
        open: parts.agents.list().filter((agent) => agent.socket !== undefined),
        ended,
      };
    }
    if (found.length > 1) {
      parts.log(`${found.length} sessions are called ${to ?? "that"}`);
      return { result: "several", agents: found };
    }
    const agent = found[0] as AgentStatus;
    if (message.trim() !== "") return sendTo(agent, sentence(message), by);
    return agent.socket === undefined ? { result: "deaf", agent } : { result: "sent", agent };
  };

  /** The same, in a plain sentence for the terminal. */
  const forUser = (passed: Passed): string => {
    switch (passed.result) {
      case "sent":
        return `Told ${passed.agent.name}; its answer is said when it comes.`;
      case "none":
        return noneFits(passed);
      case "several":
        return `Several sessions fit: ${passed.agents.map(describe).join("; ")}. Use a fuller name.`;
      case "deaf":
        return `${unreachable(passed.agent)}.`;
      case "gone":
        return `${passed.agent.name} isn't open any more.`;
      case "failed":
        return `Couldn't reach ${passed.agent.name}: ${passed.error}.`;
    }
  };

  const deliver = async (
    agent: AgentInfo,
    text: string,
    urgency: Urgency,
    deviceId?: string,
    stale?: () => boolean,
  ): Promise<Delivered> => {
    const message = { agent, text, deviceId, at: now(), stale };
    if (urgency === "reply") answeredAloud.set(agent.id, now());
    if (urgency === "fyi") {
      keep(kept, message);
      return "asked";
    }
    if (away) {
      keep(waiting, message);
      return "away";
    }
    // The agent the user is talking to answers like a conversation, without its name.
    if (agent.id === focused) {
      await parts.speak(text, deviceId);
      return "said";
    }
    if (urgency === "reply") {
      if (!parts.busy(deviceId)) {
        await parts.speak(bundle([message]), deviceId);
        return "said";
      }
      // Waiting here could outlast the agent's call, which would fail and be tried again.
      void whenFree(deviceId).then(() => parts.speak(bundle([message]), deviceId));
      return "busy";
    }
    keep(waiting, message);
    schedule(bundleMs);
    return "pause";
  };

  /**
   * A line a chat says unasked: Varys General judges when the user hears it, unless it answers
   * their own words, they talk with that chat, or nobody is here to hear it anyway.
   */
  const judged = async (
    agent: AgentInfo,
    text: string,
    urgency: Urgency,
    deviceId?: string,
    stale?: () => boolean,
  ): Promise<Delivered> => {
    const status = parts.agents.get(agent.id);
    const unasked = status === undefined || !answersFor(status);
    if (
      parts.judge === undefined ||
      urgency === "fyi" ||
      away ||
      agent.id === focused ||
      !unasked
    ) {
      return deliver(agent, text, urgency, deviceId, stale);
    }
    if (urgency === "reply") answeredAloud.set(agent.id, now());
    const moment = await parts
      .judge({ agent: spokenName(agent.name), text, soon: urgency === "reply" })
      .catch(() => undefined);
    if (moment === "back") {
      keep(untilBack, { agent, text, deviceId, at: now(), stale });
      parts.log(`kept ${agent.name}'s line until you walk in: "${text}"`);
      return "back";
    }
    if (moment === "asked") {
      keep(kept, { agent, text, deviceId, at: now(), stale });
      parts.log(`kept ${agent.name}'s line until you ask: "${text}"`);
      return "asked";
    }
    return deliver(agent, text, urgency, deviceId, stale);
  };

  /**
   * The chat that asked, while its question still waits for the user: not when it ended, or when
   * it was given something to do since, as when the user answered in the chat itself, on another
   * screen or by Remote Control.
   */
  const stillAsking = (question: KeptQuestion): AgentStatus | undefined => {
    const agent = parts.agents.get(question.agent.id);
    if (agent === undefined || agent.state === "ended") return undefined;
    if ((agent.workingSince ?? Number.NEGATIVE_INFINITY) > question.at) return undefined;
    return agent;
  };

  /**
   * Asks the questions kept while nobody was here, one at a time, after what was said meanwhile;
   * each answer goes to the chat that asked, as a new message that wakes it.
   */
  const askKept = async () => {
    await whenFree(undefined);
    for (const question of questions.splice(0)) {
      if (away) {
        questions.push(question);
        continue;
      }
      const agent = stillAsking(question);
      if (agent === undefined) {
        parts.log(`not asking ${question.agent.name}'s kept question: it moved on without it`);
        continue;
      }
      const reply = (await parts.ask?.(agent, question.text).catch(() => "")) ?? "";
      if (reply.trim() === "") {
        answered = { agent, text: question.text, at: now(), question: true };
        continue;
      }
      await sendTo(agent, sentence(reply));
    }
  };

  return {
    async direct(words) {
      const agent = focusedAgent();
      if (agent === undefined) return undefined;
      if (backToVarys.test(withoutLeadIn(words))) {
        focused = undefined;
        parts.log(`stopped talking to ${agent.name}`);
        return "Okay, back with you.";
      }
      const passed = await sendTo(agent, sentence(words.trim()));
      // It closed: what the user says next is for Varys again.
      if (passed.result === "gone" && focused === agent.id) focused = undefined;
      // Talking to one session: its answer is the reply.
      return passed.result === "sent" ? "" : spokenPassed(passed);
    },

    async tell(text, to, talk = false, by) {
      if (!talk && messageOf(text) === "") return "There is nothing to pass on.";
      const passed = await pass(text, to, by);
      if (!talk || passed.result !== "sent") return forUser(passed);
      focused = passed.agent.id;
      parts.log(`talking to ${passed.agent.name} until "back to Varys"`);
      return `The user talks with ${passed.agent.name} directly now: what they say next goes straight to it, and its answers are said without its name, until they say "back to Varys".`;
    },

    tellAgent: (agent, text) => sendTo(agent, sentence(text)),

    async handBack(agent) {
      const since = agent.workingSince;
      if (since === undefined || told.get(agent.id) === since || saidSince(agent, since)) {
        return undefined;
      }
      if (answersFor(agent) || handedBack.get(agent.id) === since) return undefined;
      // A Stop hook waits for this: past a few seconds, Varys reads the reply as before.
      const timeout = new Promise<undefined>((resolve) => {
        const wait = setTimeout(() => resolve(undefined), handBackWaitMs);
        wait.unref?.();
      });
      const unseen = await Promise.race([missed(agent), timeout]);
      if (unseen === undefined) return undefined;
      handedBack.set(agent.id, since);
      parts.log(
        `handed ${agent.name} its turn back to tell you itself${unseen.why === undefined ? "" : `: ${unseen.why}`}`,
      );
      return handBackNote(away);
    },

    async finished(agent, reply, turn = {}) {
      forgetEnded();
      lastReply.set(agent.id, reply);
      // The end of a turn handed back: the session told the user itself, or decided it can
      // wait. Either way it isn't read out, now or once it waits for them.
      const handed = handedBack.get(agent.id);
      if (turn.handedBack === true && handed !== undefined && handed === agent.workingSince) {
        handedBack.delete(agent.id);
        told.set(agent.id, handed);
        return false;
      }
      // A session Varys started for the user: the headline now, the detail stays in its chat.
      for (const [session, at] of expected) {
        if (now() - at > startedMs) expected.delete(session);
      }
      const started = [...expected.keys()].find(
        (session) => agent.sessionId?.startsWith(session) === true,
      );
      if (started !== undefined) {
        const at = expected.get(started) ?? now();
        expected.delete(started);
        if (agent.workingSince !== undefined) told.set(agent.id, agent.workingSince);
        if (saidSince(agent, at)) return false;
        await answer(agent, headline(reply) || "I'm done.");
        return true;
      }
      // Its answer to what the user told it: the headline too, never the whole reply. Not when
      // it already told them itself, with say: that was its answer, in its own words.
      const at = asked.get(agent.id);
      if (at !== undefined) {
        asked.delete(agent.id);
        if (now() - at <= answerMs) {
          if (agent.workingSince !== undefined) told.set(agent.id, agent.workingSince);
          if (saidSince(agent, at)) return false;
          await answer(agent, headline(reply) || "I'm done.");
          return true;
        }
      }
      // A turn the user started at its screen. Its outcome reaches them through Varys, at a
      // pause and with its name, unless they saw it there (`missed`). Not when it already gave
      // its answer out loud, and once per turn, as `unanswered` may say it too. A session that
      // can be handed its turn back tells them itself instead; this is for one that can't.
      const unseen = await missed(agent);
      if (unseen === undefined) return false;
      const said = await tellOutcome(agent);
      if (said && unseen.why !== undefined) parts.log(`said ${agent.name}'s answer: ${unseen.why}`);
      return said;
    },

    unanswered: (agent) => tellOutcome(agent),

    async waitsForAnswer(agent) {
      const screen = await parts.sees?.(agent).catch(() => undefined);
      if (screen?.sees === true) {
        parts.log(`didn't say ${agent.name} has a question: ${screen.why}`);
        return false;
      }
      // Said at a pause, or later still: not once the session has stopped waiting, as when the
      // user answered it in the chat.
      const at = now();
      const stale = () => {
        const still = parts.agents.get(agent.id);
        return (
          still?.state !== "approval" || still.needs !== "answer" || (still.workingSince ?? at) > at
        );
      };
      await judged(agent, waitingQuestionLine, "update", undefined, stale);
      return true;
    },

    expectOutcome(session) {
      if (session !== "") expected.set(session, now());
    },

    lastAnswer: () => (answered === undefined ? undefined : { ...answered }),

    deliver(agent, text, urgency, deviceId) {
      if (urgency === "reply") saidItself.set(agent.id, now());
      return judged(agent, text, urgency, deviceId);
    },

    presence(present) {
      const returned = present && away;
      away = !present;
      if (returned) waiting.push(...untilBack.splice(0));
      if (returned && waiting.length > 0) {
        clearTimeout(timer);
        timer = undefined;
        flush("While you were away: ");
      }
      if (returned && questions.length > 0) void askKept();
    },

    conversationEnded() {
      const agent = focusedAgent();
      if (agent !== undefined) parts.log(`stopped talking to ${agent.name}`);
      focused = undefined;
      // What the conversation didn't get to is said at the next quiet pause.
      if (toMention.length > 0) {
        waiting.push(...toMention.splice(0));
        schedule(bundleMs);
      }
    },

    focus: () => focusedAgent()?.name,

    keepQuestion(agent, question) {
      if (!away || parts.ask === undefined || agent.socket === undefined) return false;
      questions.push({ agent, text: question, at: now() });
      if (questions.length > maxKept) questions.shift();
      parts.log(`nobody is here: kept ${agent.name}'s question until you're back: "${question}"`);
      return true;
    },

    awaitAnswer(agent, question) {
      answered = { agent, text: question, at: now(), question: true };
    },

    heldNote() {
      // Lines kept until asked are Varys General's to tell now; lines for the user's return,
      // and questions, are still said as they walk in.
      const news = [
        ...current(kept.splice(0)),
        ...current(untilBack).filter((message) => !given.has(message)),
        ...questions.filter(
          (question) => !given.has(question) && stillAsking(question) !== undefined,
        ),
      ];
      const mention = current(toMention.splice(0));
      const line = (each: Message | KeptQuestion) =>
        `- ${clockTime(each.at)} ${spokenName(each.agent.name)}${"deviceId" in each ? ":" : " asks:"} ${each.text}`;
      const notes: string[] = [];
      if (mention.length > 0) {
        notes.push(
          `News from the user's chats that came while you talk with them, not said out loud yet. Once you have answered what they just said, mention it in one short sentence that opens like "By the way," and offer the next step that fits, such as bringing that chat up on the screen, reading out its question, or passing their answer on with the varys tell tool. Mention each once, and keep it to a word or two more if they are busy with something:\n${mention.map(line).join("\n")}`,
        );
      }
      if (news.length > 0) {
        for (const each of news) given.add(each);
        const lines = news.sort((a, b) => a.at - b.at).map(line);
        notes.push(
          `What the user's chats said that Varys kept for later, not said out loud yet. When they ask what's new or what they missed, tell them in a sentence or two. If the profile doesn't yet say how they want news like this, ask them in a few words whether to keep doing it this way, and note their answer there:\n${lines.join("\n")}`,
        );
      }
      return notes.join("\n\n");
    },

    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
