import type { AgentInfo, AgentRegistry, AgentStatus } from "./agent-registry.js";

/**
 * How soon an agent's words reach the user:
 *
 * - reply: an answer to something the user said; spoken in turn, with the agent's name.
 * - update: progress nobody asked for; waits for a pause and is said together with others.
 * - fyi: kept until the user checks on the agents.
 */
export type Urgency = "reply" | "update" | "fyi";

export interface SwitchboardParts {
  agents: AgentRegistry;
  /** Says it in turn on the device, as the app's speech queue does. */
  speak: (text: string, deviceId?: string) => Promise<void>;
  /** True while the device is talking to the user or waiting on them, so updates wait. */
  busy: (deviceId?: string) => boolean;
  log: (line: string) => void;
  /** How long updates gather before they are said together. */
  bundleMs?: number;
  /** How often a waiting bundle checks whether the user is free. */
  retryMs?: number;
}

/**
 * Varys's side of talking to several agents through one voice: what the user says to an agent
 * goes straight to it without a run of the voice agent, and what agents say is spoken in turn,
 * with their names, at a moment that suits the user.
 */
export interface Switchboard {
  /**
   * A hand-off from the conversation. Resolves with what the conversation should say when it
   * was for an agent or about the agents, or undefined when it is a task for the voice agent.
   */
  route(task: string): string | undefined;
  /** An agent said something out loud. Resolves once it is said, or kept for later. */
  deliver(agent: AgentInfo, text: string, urgency: Urgency, deviceId?: string): Promise<void>;
  /** The camera saw someone come in, or saw the room empty. */
  presence(present: boolean): void;
  /** The conversation closed, which ends talking to one agent. */
  conversationEnded(): void;
  /** The agent the user is talking to directly, if any. */
  focus(): string | undefined;
  stop(): void;
}

interface Message {
  agent: AgentInfo;
  text: string;
  deviceId: string | undefined;
}

const maxKept = 20;
const voiceRequest = /^The user asked Varys, by voice: "([^\n]*)"/;
const lead = /^(?:(?:and|so|okay|ok|hey|please|can you|could you|would you|varys)[,\s]+)*/i;
const backToVarys =
  /\b(back to varys|talk to varys|that'?s all for now|stop talking to (it|them|the agent))\b/i;
const checkAll =
  /\b(check on (all of them|all the agents|all agents|every agent|everyone|the agents|my agents)|how are (all )?(my|the) agents( doing)?|what are (my|the) agents (doing|up to)|status of (all )?(my|the) agents|anything new from (my|the) agents)\b/i;
const focusStart =
  /^(?:let me (?:talk|speak) (?:to|with)|put me through to|connect me (?:to|with)|switch me to|i want to (?:talk|speak) (?:to|with))\s+(.+)$/i;
const tellStart = /^(tell|ask|let)\s+(.+)$/i;
/** "Tell it…", "tell the same agent…": the agent that spoke last. */
const currentLine =
  /^(it|them|that one|the same agent|that agent|the same one|the last one)\b[,:]?\s*/i;
const maxNameWords = 5;

/** "run the tests.", so bundled lines read as sentences. */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** "Tester says: the build passed. Reviewer says: two comments are open." */
export function bundle(messages: readonly { agent: AgentInfo; text: string }[]): string {
  const byAgent = new Map<string, { name: string; texts: string[] }>();
  for (const message of messages) {
    const entry = byAgent.get(message.agent.id) ?? { name: message.agent.name, texts: [] };
    entry.texts.push(sentence(message.text));
    byAgent.set(message.agent.id, entry);
  }
  return [...byAgent.values()]
    .map(({ name, texts }) => `${name} says: ${texts.join(" ")}`)
    .join(" ");
}

/** One line per agent from the status board, e.g. "Tester is working: running the suite." */
export function statusLine(agent: AgentStatus): string {
  const note = agent.note === undefined ? "" : `: ${agent.note}`;
  switch (agent.state) {
    case "working":
      return sentence(`${agent.name} is working${note}`);
    case "waiting":
      return sentence(`${agent.name} is done and waiting for you${note}`);
    case "approval":
      return sentence(`${agent.name} needs your approval${note}`);
    case "idle":
      return sentence(`${agent.name} is idle${note}`);
    case "ended":
      return sentence(`${agent.name} has ended${note}`);
    default:
      return sentence(`${agent.name} is open${note}`);
  }
}

/** What the user said, from the task the conversation built for the agent. */
export function spokenRequest(task: string): string {
  const request = voiceRequest.exec(task)?.[1] ?? task;
  return request.trim().replace(lead, "").trim();
}

export function createSwitchboard(parts: SwitchboardParts): Switchboard {
  const bundleMs = parts.bundleMs ?? 4000;
  const retryMs = parts.retryMs ?? 1000;
  /** Updates waiting for a pause, and anything said while nobody was in the room. */
  const waiting: Message[] = [];
  const kept: Message[] = [];
  let focused: string | undefined;
  let away = false;
  let timer: NodeJS.Timeout | undefined;

  const keep = (list: Message[], message: Message) => {
    list.push(message);
    if (list.length > maxKept) list.shift();
  };

  const focusedAgent = () => {
    if (focused === undefined) return undefined;
    const agent = parts.agents.list().find((entry) => entry.id === focused);
    if (agent === undefined || !agent.canReceive) {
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

  const flush = (preface = "") => {
    if (waiting.length === 0 || away) return;
    const deviceId = waiting[0]?.deviceId;
    if (preface === "" && parts.busy(deviceId)) {
      schedule(retryMs);
      return;
    }
    const messages = waiting.splice(0);
    void parts.speak(`${preface}${bundle(messages)}`, deviceId);
  };

  /** "tester to run the suite" → the tester, and "run the suite". */
  const addressee = (rest: string): { to?: string; text: string } | undefined => {
    const pronoun = currentLine.exec(rest);
    if (pronoun !== null) return { text: rest.slice(pronoun[0].length) };
    const words = rest.split(/\s+/);
    for (let count = Math.min(maxNameWords, words.length - 1); count >= 1; count -= 1) {
      const who = words.slice(0, count).join(" ").replace(/[,:]$/, "");
      if (parts.agents.find(who) !== undefined) {
        return { to: who, text: words.slice(count).join(" ") };
      }
    }
    return undefined;
  };

  const pass = (text: string, to: string | undefined): string => {
    const message = text
      .replace(/^(?:know\s+)?(?:to|that)\b\s*/i, "")
      .replace(/^[,:]\s*/, "")
      .trim();
    const agent = parts.agents.tell(sentence(message), to);
    if (agent === undefined) {
      parts.log(`no agent session to pass a message to: "${message}"`);
      return "No agent session is open to pass that to. Tell the user so in a few words.";
    }
    if (!agent.delivered) {
      parts.log(`${agent.name} can't take messages: "${message}"`);
      return `${agent.name} can't take messages, because it wasn't started with the Varys channel. Tell the user so in a few words.`;
    }
    parts.log(`passed a message to ${agent.name}: "${message}"`);
    return `Passed it to ${agent.name}; its answer comes by itself. Say only: Okay, told ${agent.name}.`;
  };

  return {
    route(task) {
      const request = spokenRequest(task);
      if (request === "") return undefined;

      if (backToVarys.test(request)) {
        const agent = focusedAgent();
        focused = undefined;
        if (agent !== undefined) parts.log(`stopped talking to ${agent.name}`);
        return "The user is talking to you again, not to an agent. Say only: Okay, back with you.";
      }

      if (checkAll.test(request)) {
        const agents = parts.agents.list();
        const board =
          agents.length === 0 ? "No agent sessions are open." : agents.map(statusLine).join(" ");
        const news = kept.length === 0 ? "" : ` Kept for later: ${bundle(kept.splice(0))}`;
        return `The agents' status, from Varys's board: ${board}${news} Sum it up for the user in a sentence or two.`;
      }

      const wanted = focusStart.exec(request)?.[1];
      if (wanted !== undefined) {
        const agent = parts.agents.find(wanted);
        if (agent !== undefined) {
          if (!agent.canReceive) {
            return `${agent.name} can't take messages, because it wasn't started with the Varys channel. Tell the user so in a few words.`;
          }
          focused = agent.id;
          parts.log(`talking to ${agent.name} until "back to Varys"`);
          return `From now on, hand off everything the user says, word for word: it goes to ${agent.name}, until they say "back to Varys". Say only: Okay, you're talking to ${agent.name}.`;
        }
      }

      const told = tellStart.exec(request);
      const target = told === null ? undefined : addressee(told[2] ?? "");
      const text =
        target === undefined || target.text.trim() === ""
          ? undefined
          : told?.[1]?.toLowerCase() === "ask"
            ? `the user asks: ${target.text}`
            : target.text;
      // Naming another agent works while talking to one; "tell it" means the one in focus.
      if (text !== undefined && target?.to !== undefined) return pass(text, target.to);

      const agent = focusedAgent();
      if (agent !== undefined) {
        parts.agents.tell(sentence(request), agent.name);
        parts.log(`passed a message to ${agent.name}: "${request}"`);
        return `Passed it to ${agent.name}; its answer comes by itself. Don't say anything about it.`;
      }
      if (text !== undefined) return pass(text, undefined);
      return undefined;
    },

    async deliver(agent, text, urgency, deviceId) {
      const message = { agent, text, deviceId };
      if (urgency === "fyi") {
        keep(kept, message);
        return;
      }
      if (away) {
        keep(waiting, message);
        return;
      }
      // The agent the user is talking to answers like a conversation, without its name.
      if (agent.id === focused) {
        await parts.speak(text, deviceId);
        return;
      }
      if (urgency === "reply") {
        await parts.speak(bundle([message]), deviceId);
        return;
      }
      keep(waiting, message);
      schedule(bundleMs);
    },

    presence(present) {
      const returned = present && away;
      away = !present;
      if (returned && waiting.length > 0) {
        clearTimeout(timer);
        timer = undefined;
        flush("While you were away: ");
      }
    },

    conversationEnded() {
      const agent = focusedAgent();
      if (agent !== undefined) parts.log(`stopped talking to ${agent.name}`);
      focused = undefined;
    },

    focus: () => focusedAgent()?.name,

    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
