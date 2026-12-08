import { z } from "zod";
import { commandAgentSchema } from "../agents/command.js";
import { checkName } from "../agents/grants.js";
import type { AgentKind } from "../agents/kind.js";
import { agentKinds, builtInAgents, defaultAgentId, noAgentId } from "../agents/kinds.js";
import { readEditedFile } from "../core/files.js";
import { isRecord } from "../core/unknown.js";
import { connectableAgents } from "./agents.js";

// The agent section of ~/.varys/config.json. Its own file, so agents' hooks can read it without
// loading the rest of config.json's schema.

/** A name Claude Code can put in its allowed tools without it reading as another rule. */
const toolName = (kind: string) =>
  z
    .string()
    .min(1)
    .refine((name) => checkName(kind, name) === undefined, {
      error: (issue) => checkName(kind, String(issue.input)),
    });

// By kind, so a mistake names what is wrong with the entry, e.g. a missing `server`.
const toolEntry = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("user") }),
  z.strictObject({ kind: z.literal("read") }),
  z.strictObject({ kind: z.literal("web") }),
  z.strictObject({
    kind: z.literal("mcp"),
    server: toolName("MCP server"),
    tools: z.array(toolName("MCP tool")).optional(),
  }),
]);

const agentId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "agent ids are lowercase letters, digits and dashes");

/** Each agent's own section, e.g. `claudeCode: { model }`, with what may go in it. */
const agentSections = Object.fromEntries(
  builtInAgents.flatMap((kind) =>
    kind.settings === undefined ? [] : [[kind.settings.key, kind.settings.schema.prefault({})]],
  ),
);

export const agentSchema = z
  .object({
    /**
     * The agent Varys starts for voice requests and routines, by its id. "none" starts none: the
     * user's own sessions use Varys's tools, and spoken requests go to the one they work in.
     */
    default: z.string().min(1).default(defaultAgentId),
    /**
     * Runs Varys starts by itself in any hour (routines, looking back over a conversation,
     * judging when to speak), in case something keeps starting them. What the user asks for is
     * never limited.
     */
    maxUnaskedRunsPerHour: z.number().int().min(1).max(10_000).default(60),
    /**
     * Tools for requests made in a live voice conversation. By default the user's own agent
     * settings decide, and the agent asks out loud before anything hard to undo.
     */
    conversationTools: z.array(toolEntry).default([{ kind: "user" }]),
    /** Any other agent that runs from the command line, by an id of the user's choosing. */
    custom: z.record(agentId, commandAgentSchema).default({}),
    /**
     * The user's agents that don't get Varys, as they picked in setup: setup doesn't connect
     * them, and `varys doctor` doesn't ask for them.
     */
    leftOut: z.array(z.enum(connectableAgents)).default([]),
    ...agentSections,
  })
  .strict()
  .superRefine((agent, context) => {
    const builtIn = builtInAgents.map((kind) => kind.id);
    for (const id of Object.keys(agent.custom)) {
      if (builtIn.includes(id) || id === noAgentId) {
        context.addIssue({
          code: "custom",
          path: ["custom", id],
          message: `"${id}" is ${id === noAgentId ? "taken" : "built in"}; give this agent another id`,
        });
      }
    }
    const ids = [...builtIn, ...Object.keys(agent.custom), noAgentId];
    if (!ids.includes(agent.default)) {
      context.addIssue({
        code: "custom",
        path: ["default"],
        message: `must be one of ${ids.map((id) => `"${id}"`).join(", ")}`,
      });
    }
  });

/** A tool a live voice conversation's requests may use. */
export type ConversationTool = z.infer<typeof toolEntry>;

/**
 * Every agent Varys knows: the built-in ones and those config.json adds. Only the built-in ones
 * when the file or its agent section can't be read; never throws, so a hook can always call it.
 */
export async function loadAgentKinds(path: string): Promise<AgentKind[]> {
  try {
    const root: unknown = JSON.parse(await readEditedFile(path));
    const agent = isRecord(root) ? root.agent : undefined;
    return agentKinds(agentSchema.prefault({}).parse(agent).custom);
  } catch {
    return [...builtInAgents];
  }
}
