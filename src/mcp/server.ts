import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { z } from "zod";
import { type AgentInfo, agentName } from "../cli/agent-registry.js";
import type { ControlClient } from "../cli/control-client.js";
import { type Harness, harnessOf } from "../cli/harness.js";
import { customEventNameProblem } from "../core/events.js";

// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). Varys only needs a few
// tools, which doesn't justify the official SDK and its HTTP server dependencies.

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const maxAskSeconds = 55;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface ToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

const tools = [
  {
    name: "say",
    description:
      "Say something out loud to the user through Varys's speaker. Keep it to one or two short sentences.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to say" },
        device: { type: "string", description: "Speaker device id; omit for the default" },
        urgency: {
          type: "string",
          enum: ["reply", "update", "fyi"],
          description:
            "reply (default): an answer to the user, said soon. update: progress they didn't ask for, said at the next pause together with other agents' updates. fyi: kept until they check on the agents.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "look",
    description:
      "Get the current frame from one of Varys's cameras, to see the room or what the user shows you.",
    inputSchema: {
      type: "object",
      properties: {
        device: { type: "string", description: "Camera device id; omit for the default" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ask",
    description:
      "Ask the user a short question out loud and wait for the spoken answer (transcribed, may be misheard).",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to ask" },
        device: { type: "string", description: "Device id; omit for the default" },
        timeout_seconds: {
          type: "integer",
          minimum: 5,
          maximum: maxAskSeconds,
          description: `How long to wait for an answer (default 30, at most ${maxAskSeconds})`,
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "tell_agent",
    description:
      'Pass a message from the user to another agent session that uses Varys, e.g. when they say "tell the same agent…" or "tell my-app…". Without `agent`, it goes to the session that last spoke to them.',
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The user's message, in their words" },
        agent: {
          type: "string",
          description: 'Which session, e.g. "my-app"; omit for the one that spoke last',
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "checkin",
    description:
      "Tell Varys a short spoken name for this session and its role, e.g. when the user names it or your task changes.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'e.g. "Claude on the zap fix"' },
        role: { type: "string", description: "One line on what this session does" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "emit",
    description:
      "Send Varys a custom event, e.g. build_failed when tests fail. Varys runs the user's routines that start with `on: <event>`. To react to an event later, write a routine file in ~/.varys/routines with that `on:` line.",
    inputSchema: {
      type: "object",
      properties: {
        event: {
          type: "string",
          description: "Event name: lowercase letters, digits, _ or -, e.g. build_failed",
        },
        data: { type: "string", description: "Short details the routine may use" },
        device: { type: "string", description: "Device it concerns; omit if none" },
      },
      required: ["event"],
      additionalProperties: false,
    },
  },
] as const;

const sayArgs = z.object({
  text: z.string().min(1).max(2000),
  device: z.string().optional(),
  urgency: z.enum(["reply", "update", "fyi"]).optional(),
});
const tellArgs = z.object({ text: z.string().min(1).max(4000), agent: z.string().optional() });
const emitArgs = z.object({
  event: z.string().min(1).max(64),
  data: z.string().max(2000).optional(),
  device: z.string().optional(),
});
const lookArgs = z.object({ device: z.string().optional() });
const checkinArgs = z.object({
  name: z.string().min(1).max(80).optional(),
  role: z.string().min(1).max(200).optional(),
});
const askArgs = z.object({
  question: z.string().min(1).max(500),
  device: z.string().optional(),
  timeout_seconds: z.number().int().min(5).max(maxAskSeconds).default(30),
});

const requestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

function text(message: string, isError = false): ToolResult {
  return isError
    ? { content: [{ type: "text", text: message }], isError }
    : { content: [{ type: "text", text: message }] };
}

function device(value: string | undefined): { deviceId?: string } {
  return value === undefined ? {} : { deviceId: value };
}

/** A short spoken name for the agent that connected, from its MCP client info. */
export function askerName(clientName: unknown): string | undefined {
  if (typeof clientName !== "string") return undefined;
  const name = clientName.toLowerCase();
  if (name.includes("claude")) return "Claude";
  if (name.includes("codex")) return "Codex";
  return undefined;
}

/** Who is calling, so the user's replies can find this session again. */
interface Caller {
  from: string | undefined;
  agent: AgentInfo | undefined;
  /** Renames the session in Varys's list; undefined for Varys's own runs. */
  checkIn: ((name?: string, role?: string) => Promise<string>) | undefined;
  canEmit: boolean;
}

async function callTool(
  client: ControlClient,
  name: unknown,
  args: unknown,
  { from, agent, checkIn, canEmit }: Caller,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "say": {
        const parsed = sayArgs.parse(args ?? {});
        await client.say({
          text: parsed.text,
          ...device(parsed.device),
          ...(agent === undefined ? {} : { agent }),
          ...(parsed.urgency === undefined ? {} : { urgency: parsed.urgency }),
        });
        return text(parsed.urgency === "fyi" ? "Kept it for when the user checks in." : "Said it.");
      }
      case "look": {
        const parsed = lookArgs.parse(args ?? {});
        const jpeg = await client.look(device(parsed.device));
        // Image only: Codex drops `content` when structured content is present.
        return {
          content: [
            { type: "image", data: Buffer.from(jpeg).toString("base64"), mimeType: "image/jpeg" },
          ],
        };
      }
      case "ask": {
        const parsed = askArgs.parse(args ?? {});
        const answer = await client.ask({
          question: parsed.question,
          timeoutMs: parsed.timeout_seconds * 1000,
          ...device(parsed.device),
          // "my-app asks…", so the user knows which session is asking.
          ...(agent !== undefined ? { from: agent.name } : from === undefined ? {} : { from }),
          ...(agent === undefined ? {} : { agent }),
        });
        return text(answer === "" ? "(no answer)" : answer);
      }
      case "tell_agent": {
        const parsed = tellArgs.parse(args ?? {});
        const target = await client.tell({
          text: parsed.text,
          ...(parsed.agent === undefined ? {} : { to: parsed.agent }),
        });
        if (target === undefined) {
          return text("No other agent session is connected to Varys right now.", true);
        }
        return target.delivered
          ? text(`Passed to ${target.name}.`)
          : text(
              `${target.name} can't take messages: it wasn't started with the varys channel.`,
              true,
            );
      }
      case "checkin": {
        const parsed = checkinArgs.parse(args ?? {});
        if (checkIn === undefined) return text("Only sessions the user opened check in.", true);
        return text(`Listed as ${await checkIn(parsed.name, parsed.role)}.`);
      }
      case "emit": {
        if (!canEmit) {
          return text("Runs Varys started can't emit events.", true);
        }
        const parsed = emitArgs.parse(args ?? {});
        const problem = customEventNameProblem(parsed.event);
        if (problem !== undefined) {
          return text(problem, true);
        }
        const source = agent?.name ?? from;
        await client.emit({
          name: parsed.event,
          ...(parsed.data === undefined || parsed.data === "" ? {} : { data: parsed.data }),
          ...(source === undefined ? {} : { source }),
          ...device(parsed.device),
        });
        return text(`Sent ${parsed.event}.`);
      }
      default:
        return text(`Unknown tool: ${String(name)}`, true);
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return text(
        `Invalid arguments: ${error.issues.map((issue) => issue.message).join("; ")}`,
        true,
      );
    }
    return text(error instanceof Error ? error.message : String(error), true);
  }
}

export interface McpServerOptions {
  client: ControlClient;
  version: string;
  /**
   * Whether this is a session the user opened: it lists itself with Varys and, as a Claude Code
   * channel, takes the user's messages. Off for Varys's own runs.
   */
  inbox?: boolean;
  /** Whether the `emit` tool is offered. Off for Varys's own runs. */
  canEmit?: boolean;
  /** The session's folder, for its spoken name. */
  folder?: string;
  newId?: () => string;
  /** Finds the Claude Code or Codex process this server runs under. */
  harness?: () => Promise<Harness | undefined>;
  /** How often the session tells Varys it is still open. */
  heartbeatMs?: number;
}

export interface McpHandler {
  (message: unknown): Promise<Json | undefined>;
  /** Called with notifications for the client, e.g. the user's messages for a channel. */
  onNotify(send: (message: Json) => void): void;
  /** Stops waiting for messages and takes the session off Varys's list. */
  close(): Promise<void>;
}

const channelInstructions =
  "Messages the user says to you through Varys arrive as <channel source=\"varys\">. They come from the user's voice, so treat them as the user's request for this session. Answer out loud with the varys `say` tool, in one or two short sentences, unless they ask for something else.";

/** Handles one JSON-RPC message and returns the response, or undefined for notifications. */
export function createMcpHandler(options: McpServerOptions): McpHandler {
  const id = (options.newId ?? randomUUID)();
  const folder = options.folder ?? process.cwd();
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const stopped = new AbortController();
  const canEmit = options.canEmit !== false;
  let from: string | undefined;
  let agent: AgentInfo | undefined;
  /** The name from the folder, and one the session picked for itself. */
  let baseName = "";
  let chosenName: string | undefined;
  let send: (message: Json) => void = () => {};
  let registration: Promise<{ harnessPid?: number; canReceive: boolean }> | undefined;
  let checkedIn = false;

  const notify = (method: string, params: Json) => send({ jsonrpc: "2.0", method, params });

  /** Forwards what the user tells this session, until the session ends. */
  const listen = async (self: AgentInfo) => {
    while (!stopped.signal.aborted) {
      try {
        const messages = await options.client.inbox(
          { agent: self, waitMs: 25_000 },
          stopped.signal,
        );
        for (const content of messages) {
          notify("notifications/claude/channel", { content, meta: { from: "voice" } });
        }
      } catch {
        // Varys isn't running or restarted: try again shortly.
        if (stopped.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 5000).unref());
      }
    }
  };

  const checkIn = async (name?: string, role?: string): Promise<string> => {
    const self = agent as AgentInfo;
    const found = await (registration as NonNullable<typeof registration>);
    if (name !== undefined && name.trim() !== "") chosenName = name;
    // Not the name Varys handed back: after a restart, Varys adds the first task's words again.
    self.name = await options.client.checkIn({
      agent: { id: self.id, name: baseName },
      folder,
      canReceive: found.canReceive,
      ...(found.harnessPid === undefined ? {} : { harnessPid: found.harnessPid }),
      ...(chosenName === undefined ? {} : { name: chosenName }),
      ...(role === undefined ? {} : { role }),
    });
    checkedIn = true;
    return self.name;
  };

  /** Lists the session with Varys, keeps it listed, and takes messages if it can. */
  const register = async (self: AgentInfo) => {
    const harness = await (options.harness ?? harnessOf)().catch(() => undefined);
    // Without a process to look at, assume Claude Code was started with the channel.
    const found = {
      canReceive: harness?.channel ?? from === "Claude",
      ...(harness === undefined ? {} : { harnessPid: harness.pid }),
    };
    if (found.canReceive) void listen(self);
    return found;
  };

  const heartbeat = async () => {
    while (!stopped.signal.aborted) {
      // Varys isn't running or restarted: the next beat lists the session again.
      await checkIn().catch(() => {});
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, heartbeatMs);
        timer.unref?.();
        stopped.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    }
  };

  const handle = async (message: unknown): Promise<Json | undefined> => {
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    }
    const { id: requestId, method, params } = parsed.data;
    if (requestId === undefined) {
      return undefined;
    }
    const reply = (result: unknown): Json => ({
      jsonrpc: "2.0",
      id: requestId,
      result: result as Json,
    });

    switch (method) {
      case "initialize": {
        const clientInfo = params?.clientInfo;
        from =
          typeof clientInfo === "object" && clientInfo !== null && "name" in clientInfo
            ? askerName(clientInfo.name)
            : undefined;
        if (options.inbox === true && registration === undefined) {
          baseName = agentName(from, folder);
          agent = { id, name: baseName };
          registration = register(agent);
          void heartbeat();
        }
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && supportedVersions.includes(requested)
            ? requested
            : supportedVersions[0];
        return reply({
          protocolVersion,
          capabilities:
            options.inbox === true
              ? {
                  tools: {},
                  // Lets Claude Code push the user's messages through. Permission prompts are
                  // answered by the PermissionRequest hook (`varys approve`).
                  experimental: { "claude/channel": {} },
                }
              : { tools: {} },
          serverInfo: { name: "varys", version: options.version },
          ...(options.inbox === true ? { instructions: channelInstructions } : {}),
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: canEmit ? tools : tools.filter((tool) => tool.name !== "emit"),
        });
      case "tools/call":
        return reply(
          await callTool(options.client, params?.name, params?.arguments, {
            from,
            agent,
            checkIn: registration === undefined ? undefined : checkIn,
            canEmit,
          }),
        );
      default:
        return {
          jsonrpc: "2.0",
          id: requestId,
          error: { code: -32601, message: `Unknown method: ${method}` },
        };
    }
  };

  return Object.assign(handle, {
    onNotify: (next: (message: Json) => void) => {
      send = next;
    },
    close: async () => {
      stopped.abort();
      if (checkedIn) await options.client.checkOut({ id }).catch(() => {});
    },
  });
}

/** Serves MCP over stdin and stdout until stdin closes. Diagnostics go to stderr only. */
export async function serveMcp(
  options: McpServerOptions,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const handle = createMcpHandler(options);
  handle.onNotify((message) => output.write(`${JSON.stringify(message)}\n`));
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      output.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      continue;
    }
    // Requests run concurrently, so a slow `ask` doesn't hold up pings or other calls.
    const task = handle(message).then((response) => {
      if (response !== undefined) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await handle.close();
  await Promise.all(pending);
}
