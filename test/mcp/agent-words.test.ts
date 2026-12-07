import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandAgentSchema, commandArgs } from "../../src/agents/command.js";
import { conversationPrompt } from "../../src/agents/conversation-prompt.js";
import { replyInstructions } from "../../src/agents/reply.js";
import { inboxMessage } from "../../src/agents/session-inbox.js";
import { varysNote } from "../../src/cli/commands/notify.js";
import { setupCommand } from "../../src/cli/view/terminal.js";
import { sessionInstructions } from "../../src/mcp/server.js";
import { offeredTo, toolListing, tools } from "../../src/mcp/tools.js";
import { ensureAgentWorkspace } from "../../src/memory/workspace.js";

// What agents are told about Varys's tools, wherever they read it. Varys is there to help them
// serve the user, so the words invite them to use it when it helps, and keep only the limits that
// protect the user (short spoken lines, no step-by-step chatter). Words like "only when the user
// asks" read to an agent as "leave Varys alone", and it then never looked, checked or spoke.

const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";

async function skill(): Promise<string> {
  return readFile(new URL("../../plugin/skills/varys/SKILL.md", import.meta.url), "utf8");
}

describe("the words agents read about Varys", () => {
  it("invite every session to use the tools whenever they help the user", async () => {
    const texts = {
      sessionInstructions,
      varysNote: varysNote(true),
      skill: await skill(),
    };
    for (const [where, text] of Object.entries(texts)) {
      expect(text, where).toMatch(/whenever (they|it) helps?/);
      expect(text, where).not.toMatch(/use them only|only when the user would want/i);
      expect(text, where).not.toMatch(/Use them\s+when the user asks/);
    }
  });

  it("never tell a chat that Varys speaks for it, which kept chats from using say", async () => {
    const texts = {
      sessionInstructions,
      varysNote: varysNote(true),
      inboxMessage: inboxMessage("is it done?"),
      skill: await skill(),
    };
    for (const [where, text] of Object.entries(texts)) {
      expect(text, where).not.toMatch(/say it twice|says that much for you|Varys reads it out/);
      expect(text, where).not.toMatch(/Varys says the first sentence|Don't use Varys's say/);
    }
    // They say what to do instead: tell the user, or ask, through Varys when they are away.
    expect(sessionInstructions).toMatch(/they hear you only through Varys/);
    expect(varysNote(true)).toMatch(/Varys is the only way they hear you/);
  });

  it("say what Varys is the same way everywhere: the senses and voice around the user's agent", async () => {
    const folder = await mkdtemp(join(tmpdir(), "varys-words-"));
    try {
      const agent = join(folder, "agent");
      await ensureAgentWorkspace({
        agent,
        memory: join(agent, "memory"),
        frames: join(folder, "f"),
      });
      const command = commandArgs(commandAgentSchema.parse({ command: "aider" }), {
        runId: "r",
        prompt: "hi",
        tools: [{ kind: "user" }],
        persist: false,
        timeoutMs: 1000,
      });
      const texts = {
        sessionInstructions,
        varysNote: varysNote(true),
        replyInstructions,
        commandRun: command.ok ? (command.input ?? command.args.join(" ")) : "",
        conversation: conversationPrompt("what are you?", ""),
        setup: setupCommand("routine", { home: folder, routines: folder, agent })?.command ?? "",
        workspace: await readFile(join(agent, "AGENTS.md"), "utf8"),
      };
      for (const [where, text] of Object.entries(texts)) {
        // Varys gives the agent a microphone, camera and speaker; it isn't an assistant of its own.
        expect(text, where).toMatch(/microphone, camera and speaker/);
        expect(text, where).not.toMatch(/voice assistant|You are Varys|voice of this computer/i);
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("keep the note a new session gets short, as Claude Code's also get the server's instructions", () => {
    // The tools are described in the tools and the server's instructions; the note adds that
    // Varys is running, the tools' names and when to reach the user.
    expect(new TextEncoder().encode(varysNote(true)).length).toBeLessThanOrEqual(512);
  });

  it("name look in the note a new session gets, beside now, say, ask and when", () => {
    for (const name of ["now", "look", "say", "ask", "when"]) {
      expect(varysNote(false)).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it("don't tell an agent both to give progress as an update and never to narrate it", () => {
    const say = description("say");
    expect(say).not.toContain("Don't narrate progress");
    expect(say).toContain("update");
    expect(say).not.toContain("for when they may be away from the screen");
  });

  it("keep the tools a run is offered under 17.5 KB, as each run reads them all", () => {
    const listing = JSON.stringify(tools.filter((tool) => offeredTo(tool, false)).map(toolListing));
    expect(new TextEncoder().encode(listing).length).toBeLessThanOrEqual(17.5 * 1024);
  });

  it("don't spell out a default or a limit the argument's schema already gives", () => {
    for (const tool of tools) {
      const properties = toolListing(tool).inputSchema.properties as Record<
        string,
        { description?: string; default?: unknown; maximum?: number }
      >;
      for (const [name, property] of Object.entries(properties)) {
        const where = `${tool.name}.${name}`;
        if (property.default !== undefined) {
          expect(property.description, where).not.toContain(`default ${property.default}`);
        }
        if (property.maximum !== undefined) {
          expect(property.description, where).not.toContain(`at most ${property.maximum}`);
        }
      }
    }
  });

  it("say that the permission check can't tell what a screen press does", () => {
    const screen = description("screen");
    // Varys's tools need no asking in its runs, so a press of Send is the agent's own call.
    expect(screen).toMatch(/permission check .* can't tell what a press does/);
    expect(screen).toContain("only when the user asked for exactly that");
    // Voice runs ask with a short spoken reply, not the ask tool, so it names no way to ask.
    expect(screen).not.toMatch(/with ask\b/);
    // cmd+[ is back only on a Mac; elsewhere it is ctrl+[, which is Escape.
    expect(screen).not.toContain("cmd+[");
  });

  it("say that a picked speaker gives way once the user moves elsewhere", () => {
    expect(description("use")).toContain("a picked speaker only until the user moves elsewhere");
    expect(description("use")).not.toContain("kept until changed");
  });
});
