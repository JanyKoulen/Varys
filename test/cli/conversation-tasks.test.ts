import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { AgentStatus } from "../../src/cli/agent-registry.js";
import type { App } from "../../src/cli/app.js";
import { createConversationTasks, toolActivity } from "../../src/cli/conversation-tasks.js";
import type { Agent, AgentRequest } from "../../src/core/providers.js";
import type { ShelfEntry } from "../../src/routines/shelf.js";

/** A real folder: a project whose folder is gone isn't run. */
const site = { name: "website", folder: tmpdir(), words: [] };

function setup(options: { open?: AgentStatus[]; saved?: string[]; shelf?: ShelfEntry[] } = {}) {
  const runs: { folder: string; request: AgentRequest }[] = [];
  const told: { agent: string; text: string }[] = [];
  const spoken: string[] = [];
  const agentIn = (folder: string): Agent => ({
    name: "claude-code",
    available: async () => ({ ok: true }) as unknown as Awaited<ReturnType<Agent["available"]>>,
    run: async (request) => {
      runs.push({ folder, request });
      return { ok: true, spoken: "Done.", sessionId: request.resumeSessionId ?? "new-chat" };
    },
  });
  const chats: Array<string | undefined> = [];
  const app = {
    log: () => {},
    trace: () => {},
    record: () => {},
    ran: () => {},
    speak: async (text: string) => {
      spoken.push(text);
    },
    recent: { digest: () => "", recordSpoken: () => {}, recordEvent: () => {}, entries: () => [] },
    agents: { list: () => options.open ?? [] },
    shelf: { entries: () => options.shelf ?? [] },
    switchboard: {
      tellAgent: async (agent: AgentStatus, text: string) => {
        told.push({ agent: agent.name, text });
        return { result: "sent", agent };
      },
    },
    task: (
      _title: string,
      work: () => Promise<string>,
      _folder?: string,
      _session?: unknown,
      chat?: string,
    ) => {
      chats.push(chat);
      return work();
    },
    conversation: { add: () => {} },
  } as unknown as App;
  const tasks = createConversationTasks({
    app: () => app,
    agentIn,
    home: "/Users/a/Varys General",
    agentName: "claude-code",
    tools: [],
    profile: async () => "",
    places: { choose: vi.fn() },
    placeFolders: () => [],
    projects: { list: () => [site], named: () => [] },
    savedSessions: async () => options.saved ?? [],
  });
  return { tasks, runs, told, spoken, chats };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("handing a request to a project", () => {
  it("starts a new chat for a task of its own", async () => {
    const t = setup({ saved: ["mine"] });
    expect(await t.tasks.handOff("website", "check the video and write a note")).toContain(
      "Started in website",
    );
    await settle();
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]?.folder).toBe(site.folder);
    expect(t.runs[0]?.request.resumeSessionId).toBeUndefined();
    expect(t.spoken).toEqual(["website says: Done."]);
    expect(t.chats).toEqual(["new chat"]);
  });

  it("puts it in the user's open chat there when they ask for the same chat", async () => {
    const open: AgentStatus = {
      id: "a1",
      name: "website",
      folder: `${site.folder}/`.slice(0, -1),
      sessionId: "mine",
      socket: "/sock/a1",
      state: "idle",
      lastActive: 1,
    };
    const t = setup({ open: [open], saved: ["mine"] });
    expect(await t.tasks.handOff("website", "use the blue header", true)).toContain(
      "the user's open chat",
    );
    expect(t.told).toEqual([{ agent: "website", text: "use the blue header" }]);
    expect(t.runs).toEqual([]);
  });

  it("goes on in the user's latest chat there when none is open, not one Varys started", async () => {
    const shelf: ShelfEntry[] = [
      { kind: "task", id: "t1", since: 0, at: 0, title: "x", sessionId: "varys-chat" },
    ];
    const t = setup({ saved: ["varys-chat", "mine", "older"], shelf });
    expect(await t.tasks.handOff("website", "add that to the plan", true)).toContain("latest chat");
    await settle();
    expect(t.runs.map((run) => run.request.resumeSessionId)).toEqual(["mine"]);
    expect(t.chats).toEqual(["your chat"]);
  });
});

describe("toolActivity", () => {
  it("says in plain words what a tool call means the task is doing", () => {
    expect(toolActivity("mcp__claude-in-chrome__navigate")).toBe("using Chrome");
    expect(toolActivity("mcp__varys__say")).toBe("talking to you");
    expect(toolActivity("mcp__google_calendar__list_events")).toBe("using google calendar");
    expect(toolActivity("Bash")).toBe("running commands");
    expect(toolActivity("WebSearch")).toBe("searching the web");
    expect(toolActivity("shell")).toBe("running commands");
    expect(toolActivity("file_change")).toBe("editing files");
    expect(toolActivity("Something")).toBe("working on it");
  });
});
