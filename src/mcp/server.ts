import { createInterface } from "node:readline";
import { z } from "zod";
import type { ControlClient } from "../cli/control-client.js";

// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). Varys only needs three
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
] as const;

const sayArgs = z.object({ text: z.string().min(1).max(2000), device: z.string().optional() });
const lookArgs = z.object({ device: z.string().optional() });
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

async function callTool(
  client: ControlClient,
  name: unknown,
  args: unknown,
  from: string | undefined,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "say": {
        const parsed = sayArgs.parse(args ?? {});
        await client.say({ text: parsed.text, ...device(parsed.device) });
        return text("Said it.");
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
          ...(from === undefined ? {} : { from }),
        });
        return text(answer === "" ? "(no answer)" : answer);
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
}

/** Handles one JSON-RPC message and returns the response, or undefined for notifications. */
export function createMcpHandler(options: McpServerOptions) {
  let from: string | undefined;
  return async (message: unknown): Promise<Json | undefined> => {
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    }
    const { id, method, params } = parsed.data;
    if (id === undefined) {
      return undefined;
    }
    const reply = (result: unknown): Json => ({ jsonrpc: "2.0", id, result: result as Json });

    switch (method) {
      case "initialize": {
        const clientInfo = params?.clientInfo;
        from =
          typeof clientInfo === "object" && clientInfo !== null && "name" in clientInfo
            ? askerName(clientInfo.name)
            : undefined;
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && supportedVersions.includes(requested)
            ? requested
            : supportedVersions[0];
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "varys", version: options.version },
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools });
      case "tools/call":
        return reply(await callTool(options.client, params?.name, params?.arguments, from));
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown method: ${method}` },
        };
    }
  };
}

/** Serves MCP over stdin and stdout until stdin closes. Diagnostics go to stderr only. */
export async function serveMcp(
  options: McpServerOptions,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const handle = createMcpHandler(options);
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
  await Promise.all(pending);
}
