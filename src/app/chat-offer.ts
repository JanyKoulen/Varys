import { agentLabel } from "../agents/kinds.js";
import type { AgentInfo, AgentStatus } from "../chats/agent-registry.js";
import { parseApproval } from "../chats/approve.js";
import { errorMessage } from "../core/unknown.js";

// When Varys says a chat's news the user didn't ask for, in a quiet room, it offers the next
// step: "Want me to bring it up?" Whatever the user answers goes to Varys's own agent, which
// knows the chat and does what they want: puts its window in front, reads its question, or
// passes their answer on. A plain "no" only gets an "Okay."

/** How long the user has to answer the offer. */
const answerMs = 15_000;
/** The offer, said after the chat's news. */
export const offerLine = "Want me to bring it up?";

export interface ChatOfferParts {
  /** Asks out loud where the news is said; only the user's own voice answers. "" for none. */
  ask: (question: string, deviceId: string | undefined, timeoutMs: number) => Promise<string>;
  say: (text: string, deviceId: string | undefined) => Promise<void>;
  /** Hands a request to Varys's own agent, which says what it did; false when it has none. */
  handToAgent?: (request: string, deviceId: string) => Promise<boolean>;
  /** What Varys knows of the chat now. */
  agent: (id: string) => AgentStatus | undefined;
  log: (line: string) => void;
}

/** What Varys's own agent is told: the news, the user's answer, and the chat. */
export function offerRequest(news: string, answer: string, chat: AgentStatus | undefined): string {
  const about =
    chat === undefined
      ? ""
      : [
          `The chat is ${chat.name}`,
          chat.harness === undefined ? "" : `, a ${agentLabel(chat.harness)} session`,
          chat.folder === undefined ? "" : ` in ${chat.folder}`,
          chat.title === undefined ? "" : `, titled "${chat.title}"`,
          ".",
        ].join("");
  return [
    `Varys just told the user out loud: "${news} ${offerLine}"`,
    `They answered: "${answer}"`,
    about,
    "Do what they want. To bring the chat up, put its window in front on the screen with the varys screen tool: the window it runs in, found by its folder or title. To answer it, pass their words on with the varys tell tool. If they said no or not now, do nothing. Then say in a few words what you did.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Says one chat's news with the offer, and acts on the answer. Never throws. */
export function createChatOffer(
  parts: ChatOfferParts,
): (agent: AgentInfo, news: string, deviceId: string | undefined) => Promise<void> {
  return async (agent, news, deviceId) => {
    try {
      // Without an agent of its own, Varys can only say the news.
      if (parts.handToAgent === undefined || deviceId === undefined) {
        await parts.say(news, deviceId);
        return;
      }
      const answer = (await parts.ask(`${news} ${offerLine}`, deviceId, answerMs)).trim();
      if (answer === "") return;
      // A plain no needs no agent; "no, tell it yes" does.
      if (parseApproval(answer) === "deny" && answer.split(/\s+/).length <= 3) {
        await parts.say("Okay.", deviceId);
        return;
      }
      parts.log(`Varys's agent is acting on the answer about ${agent.name}`);
      const handed = await parts.handToAgent(
        offerRequest(news, answer, parts.agent(agent.id)),
        deviceId,
      );
      if (!handed) await parts.say("I have no agent of my own to do that.", deviceId);
    } catch (error) {
      parts.log(`offering to bring up ${agent.name} failed: ${errorMessage(error)}`);
    }
  };
}
