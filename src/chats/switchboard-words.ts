import type { AgentKind } from "../agents/kind.js";
import { findSessionAgent } from "../agents/kinds.js";
import { createSentenceSplitter } from "../voice/sentences.js";
import { type AgentInfo, type AgentStatus, waitNote } from "./agent-registry.js";

// The switchboard's words: what it listens for in what the user says to or about their chats,
// and how it says what the chats did and said. switchboard.ts decides when.

/** What became of words for a session. */
export type Passed =
  | { result: "sent"; agent: AgentStatus }
  /**
   * No open session fits. For words meant for a session by name: the sessions that are open, and
   * the one that name fits that has ended, if any.
   */
  | { result: "none"; open?: AgentStatus[]; ended?: AgentStatus }
  /** Several sessions fit; the user picks one, and the words go to it then. */
  | { result: "several"; agents: AgentStatus[] }
  /** It has no inbox: its agent can't take messages, or its version is too old. */
  | { result: "deaf"; agent: AgentStatus }
  /** Its inbox is gone, so it has ended. */
  | { result: "gone"; agent: AgentStatus }
  | { result: "failed"; agent: AgentStatus; error: string };

export const backToVarys =
  /\b(back to varys|talk to varys|that'?s all for now|stop talking to (it|them|the agent))\b/i;
/** "to run the tests" or "know that main is green" → what to pass on. */
export function messageOf(text: string): string {
  return text
    .replace(/^(?:know\s+)?(?:to|that)\b\s*/i, "")
    .replace(/^[,:]\s*/, "")
    .trim();
}

/** "run the tests.", so bundled lines read as sentences. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** A headline is said in a few seconds: longer sentences are cut at a word. */
const maxHeadlineChars = 160;
const maxQuestionChars = 120;
/** A first sentence this short ("Done.", "All set.") says little alone: the next one joins it. */
const minHeadlineWords = 4;

/** The sentences of a reply as they would be said: no markdown, code or file paths. */
function spokenSentences(text: string): string[] {
  const splitter = createSentenceSplitter();
  return [...splitter.push(text), ...splitter.flush()];
}

/** Cut at a word, so a long sentence doesn't end halfway through one. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text
    .slice(0, max + 1)
    .replace(/\s*\S*$/, "")
    .replace(/[\s,;:]+$/, "");
  return `${cut === "" ? text.slice(0, max) : cut}…`;
}

const wordCount = (text: string) => text.split(/\s+/).filter((word) => word !== "").length;
const endsInQuestion = (text: string) => /\?["'”’)\]]*$/.test(text);

/**
 * What Varys says of a chat's reply: a short reply whole, else its first sentence (with the next
 * one when the first only says "Done.") and the question it ends on, if any, so the user knows it
 * waits on them. The detail stays in the chat for the user to read. "" when the reply has
 * nothing to say.
 */
export function headline(reply: string | undefined): string {
  const sentences = spokenSentences(reply ?? "");
  const whole = sentences.join(" ");
  if (sentences.length <= 2 && whole.length <= maxHeadlineChars) return whole;
  let first = sentences[0];
  if (first === undefined) return "";
  let used = 1;
  for (; used < sentences.length && wordCount(first) < minHeadlineWords; used++) {
    first = `${first} ${sentences[used]}`;
  }
  first = clip(first, maxHeadlineChars);
  // Only a question near the end waits on the user; one in the middle was answered there.
  const question = sentences
    .slice(Math.max(used, sentences.length - 2))
    .reverse()
    .find(endsInQuestion);
  return question === undefined ? first : `${first} ${clip(question, maxQuestionChars)}`;
}

/**
 * What a session that finished a long turn has Varys say: its headline, after "I'm done." as
 * nobody asked it anything just now.
 */
export function doneLine(reply: string | undefined): string {
  const said = headline(reply);
  return said === "" ? "I'm done." : `I'm done. ${said}`;
}

/**
 * How a session or project is named out loud, before what it says or does. A project called
 * Varys would be "Varys says: …", as if Varys itself spoke, so it is "Your Varys chat", as a
 * session in its folder is called. A name with a comma, e.g. "tester, the second", gets a
 * closing one, so the pause shows where the name ends: "tester, the second, is working".
 */
export function spokenName(name: string): string {
  const trimmed = name.trim();
  if (/^varys$/i.test(trimmed)) return "Your Varys chat";
  // "your Varys chat" opens what is said.
  const named = trimmed.replace(/^your\b/, "Your");
  return named.includes(",") ? `${named},` : named;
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
    .map(({ name, texts }) => `${spokenName(name)} says: ${texts.join(" ")}`)
    .join(" ");
}

function plainWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * The note on what a session does, unless its name already says it: "fix the jump in game" is
 * working on "Fix the jump." in its first turn.
 */
function noteOf(agent: AgentStatus): string {
  // Words that only say what the state already says.
  if (agent.note === undefined || agent.note === waitNote(agent)) return "";
  const topic = agent.topic === undefined ? "" : plainWords(agent.topic);
  const said =
    topic !== "" &&
    plainWords(agent.name).includes(topic) &&
    plainWords(agent.note).startsWith(topic);
  return said ? "" : `: ${agent.note}`;
}

/**
 * The session's name with its title in the user's list of chats, when the name doesn't hold it:
 * `website ("fix the zap sound")`, which tells two chats in one project apart. With `topic`, a
 * chat called after its place and without a title has its topic instead: `your Varys chat ("check
 * the latest PR")`, so several of them read differently.
 */
function titledName(agent: AgentStatus, { topic = false } = {}): string {
  const name = spokenName(agent.name);
  const title = agent.title === undefined ? "" : plainWords(agent.title);
  if (title !== "")
    return plainWords(agent.name).includes(title) ? name : `${name} ("${agent.title}")`;
  return topic && showsTopic(agent) ? `${name} ("${agent.topic}")` : name;
}

/** A chat called after its place ("your Varys chat") with a topic its name doesn't hold. */
function showsTopic(agent: AgentStatus): boolean {
  const topic = agent.topic === undefined ? "" : plainWords(agent.topic);
  return (
    topic !== "" &&
    agent.title === undefined &&
    /^your\b/i.test(agent.name.trim()) &&
    !plainWords(agent.name).includes(topic)
  );
}

/**
 * One line per agent from the status board, e.g. "Tester is working: running the suite."
 * `titled` adds each chat's title, for Claude, to tell same-named chats apart by; `topic` adds a
 * place-named chat's topic where it has no title.
 */
export function statusLine(agent: AgentStatus, { titled = false, topic = false } = {}): string {
  const name = titled ? titledName(agent, { topic }) : spokenName(agent.name);
  // The topic in the name already says what its first request was.
  const shown = titled && topic && showsTopic(agent);
  const note =
    shown && plainWords(agent.note ?? "").startsWith(plainWords(agent.topic ?? ""))
      ? ""
      : noteOf(agent);
  switch (agent.state) {
    case "working":
      return sentence(`${name} is working${note}`);
    case "waiting":
      return agent.failed === true
        ? sentence(`${name} stopped because of an error${note}`)
        : sentence(`${name} is done and waiting for you${note}`);
    case "approval":
      switch (agent.needs) {
        case "answer":
          return sentence(`${name} has a question for you${note}`);
        case "permission":
          return sentence(`${name} needs your permission${note}`);
        default:
          return sentence(`${name} needs your approval${note}`);
      }
    case "idle":
      return sentence(`${name} is idle${note}`);
    case "ended":
      return sentence(`${name} has ended${note}`);
    default:
      return sentence(`${name} is open${note}`);
  }
}

/** `game ("fix the jump") is working: ...`, to tell same-named sessions apart. */
export function describe(agent: AgentStatus): string {
  return statusLine(agent, { titled: true }).replace(/\.$/, "");
}

export const unreachable = (agent: AgentStatus) => {
  const kind = findSessionAgent(agent.harness);
  if (kind !== undefined && !kind.can.deliver) {
    return `${agent.name} is a ${kind.label} session, and those can't take messages yet`;
  }
  const needs = kind?.deliverNeeds;
  return needs === undefined
    ? `${agent.name} can't take messages`
    : `${agent.name} can't take messages: it needs ${needs}`;
};

/** What Varys says in the conversation about words it passed to a session, word for word. */
export function spokenPassed(passed: Passed): string {
  switch (passed.result) {
    case "sent":
      return `Okay, told ${passed.agent.name}.`;
    case "none":
      return "No session is open to pass that to.";
    case "several":
      return `There are ${passed.agents.length}: ${passed.agents.map(describe).join(", or ")}. Which one?`;
    case "deaf":
      return `${unreachable(passed.agent)}.`;
    case "gone":
      return `${passed.agent.name} isn't open any more.`;
    case "failed":
      return `I couldn't reach ${passed.agent.name}.`;
  }
}

/** What a "none fits" answer adds about which chats Varys can reach at all. */
const reach =
  "A chat closed in its app takes messages again once the user opens it there. Varys only " +
  "knows chats running on this computer: one running in the cloud, on claude.ai or the web, " +
  "never reaches it.";

/** How many open sessions a "none fits" answer names. */
const maxNamed = 6;

/**
 * Why words for a session by name went nowhere, and what can take them: the sessions that are
 * open, by the names they answer to, and whether the one named has closed. A chat that isn't
 * running, e.g. one closed in the Claude app, takes messages again once it is open. A chat
 * running in the cloud (claude.ai, the phone app, the web) has no hooks on this computer, so Varys
 * never sees it: saying so keeps Claude from telling the user to bring it up in the app.
 */
export function noneFits(passed: { open?: AgentStatus[]; ended?: AgentStatus }): string {
  if (passed.open === undefined) return "No session fits that name.";
  const closed =
    passed.ended === undefined
      ? "No open session fits that name, and Varys hasn't seen one by that name lately."
      : `${spokenName(passed.ended.name)} isn't open any more.`;
  const names = [...new Set(passed.open.map((agent) => titledName(agent, { topic: true })))];
  const listed =
    names.length === 0
      ? "No session that takes messages is open now."
      : `Open now: ${names.slice(0, maxNamed).join("; ")}${names.length > maxNamed ? `; and ${names.length - maxNamed} more` : ""}.`;
  return `${closed} ${listed} ${reach}`;
}

/**
 * What a session is told when its turn is handed back: the user didn't see it end, so it decides
 * itself whether they hear about it. Varys reading the first sentence of its reply for it meant
 * the user heard half an answer and never the question the session needed answered.
 */
export function handBackNote(away: boolean): string {
  return [
    "Varys: the user didn't see this turn end",
    away
      ? "(they're out of the room; Varys holds what you say until they're back),"
      : "(they're away from the screen, or this chat isn't in front),",
    "so they haven't heard what you did. If it's something they'd want to know, tell them with",
    "Varys's say tool, in one or two plain spoken sentences. If you need their decision to go",
    "on, ask them with Varys's ask tool. If it can wait until they look, end your turn without",
    "saying anything more.",
  ].join(" ");
}

/** How many other sessions the line for an agent names. */
const maxOtherSessions = 8;

/** How much a session's state is news for the user: lower comes first. */
export function newsRank(agent: AgentStatus): number {
  switch (agent.state) {
    case "approval":
      return 0;
    case "working":
      return 1;
    case "waiting":
      return 2;
    default:
      return 3;
  }
}

/**
 * The open sessions, the news first: the ones that need the user, then working, then done and
 * waiting with an answer, then the rest; each group by when it was last active.
 */
export function byNews(sessions: readonly AgentStatus[]): AgentStatus[] {
  return sessions
    .filter((agent) => agent.state !== "ended")
    .sort((a, b) => newsRank(a) - newsRank(b) || b.lastActive - a.lastActive);
}

/**
 * The user's other open sessions, for an agent that calls `now`: which agent each runs, in which
 * folder, and what it does, e.g. `website (Codex in /code/website) is working: fix the login.` So
 * a session knows another works in its folder, or that the user is busy with one that needs
 * them. Empty when there are none. `kinds` names the agents, config.json's too.
 */
export function otherSessionsNote(
  sessions: readonly AgentStatus[],
  kinds?: readonly AgentKind[],
): string {
  const open = byNews(sessions);
  if (open.length === 0) return "";
  const lines = open.slice(0, maxOtherSessions).map((agent) => {
    const label = findSessionAgent(agent.harness, kinds)?.label;
    const where = agent.folder === undefined ? undefined : `in ${agent.folder}`;
    // Without commas, which would read as the end of the name.
    const about = [label, where].filter((part) => part !== undefined).join(" ");
    return statusLine({ ...agent, name: about === "" ? agent.name : `${agent.name} (${about})` });
  });
  const more = open.length - lines.length;
  return [
    "The user's other agent sessions on this computer:",
    ...lines,
    ...(more > 0 ? [`And ${more} more.`] : []),
  ].join(" ");
}
