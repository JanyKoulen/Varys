import { describe, expect, it } from "vitest";
import { createChatOffer, offerLine, offerRequest } from "../../src/app/chat-offer.js";
import type { AgentStatus } from "../../src/chats/agent-registry.js";

const chat = {
  id: "web",
  name: "tester",
  folder: "/code/web",
  harness: "claude-code",
} as AgentStatus;
const news = "tester says: I have a question for you, waiting in the chat.";

function setup(answer: string, handed = true) {
  const asked: string[] = [];
  const said: string[] = [];
  const requests: string[] = [];
  const offer = createChatOffer({
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
    say: async (text) => {
      said.push(text);
    },
    handToAgent: async (request) => {
      requests.push(request);
      return handed;
    },
    agent: (id) => (id === chat.id ? chat : undefined),
    log: () => {},
  });
  return { offer, asked, said, requests };
}

describe("chat offer", () => {
  it("says the news with the offer and hands the answer to Varys's agent", async () => {
    const { offer, asked, said, requests } = setup("yes, bring it up");
    await offer(chat, news, "office");
    expect(asked).toEqual([`${news} ${offerLine}`]);
    expect(said).toEqual([]);
    expect(requests).toEqual([offerRequest(news, "yes, bring it up", chat)]);
    expect(requests[0]).toContain("in /code/web");
    expect(requests[0]).toContain("screen tool");
  });

  it("only says okay to a plain no, and nothing when nobody answers", async () => {
    const no = setup("no thanks");
    await no.offer(chat, news, "office");
    expect(no.said).toEqual(["Okay."]);
    expect(no.requests).toEqual([]);

    const silent = setup("");
    await silent.offer(chat, news, "office");
    expect(silent.said).toEqual([]);
    expect(silent.requests).toEqual([]);
  });

  it("passes a no that says more on to the agent", async () => {
    const { offer, requests } = setup("no, just tell it to go ahead");
    await offer(chat, news, "office");
    expect(requests).toHaveLength(1);
  });

  it("only says the news where it can't act on an answer", async () => {
    const { offer, asked, said } = setup("yes");
    await offer(chat, news, undefined);
    expect(asked).toEqual([]);
    expect(said).toEqual([news]);
  });

  it("says so when Varys has no agent of its own", async () => {
    const { offer, said } = setup("yes", false);
    await offer(chat, news, "office");
    expect(said).toEqual(["I have no agent of my own to do that."]);
  });
});
