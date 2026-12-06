import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AgentKind } from "../agents/kind.js";
import { allSessionAgents, builtInAgents, findSessionAgent } from "../agents/kinds.js";
import { type AgentInfo, agentName } from "../chats/agent-registry.js";
import { type Harness, harnessOf } from "../chats/harness.js";
import type { ControlClient } from "../control/control-client.js";
import { defined } from "../core/defined.js";
import { callTool, offeredTo, type Progress, toolListing, tools } from "./tools.js";

// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). Varys only needs a few
// tools, which doesn't justify the official SDK and its HTTP server dependencies.

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * Told to a session the user opened (Claude Code puts it in the session's instructions). It comes
 * before the tools: where an agent finds tools by searching for them, as Claude Code does when
 * many are connected, this is what tells it Varys has any. So it opens with what they are for,
 * then how the user hears this session. Claude Code cuts it at 2 KB.
 */
export const sessionInstructions = [
  "Varys is the user's voice assistant on this computer: it gives you the microphone, camera and",
  "speaker of the room they are in, so you can reach them when they are away from the screen.",
  "Its tools: say speaks a short line; ask asks out loud and returns the spoken answer; now says",
  "who is in the room, what was heard, what the screen shows (window, selection, clipboard),",
  "what Varys waits for and what the user's other agent sessions do, with no picture; look sees",
  "through a camera, or takes a photo to keep; use picks the speaker, microphone or camera Varys",
  "uses; screen scrolls, switches apps, presses things by their words and types on this computer;",
  "watch watches the room or the screen for up to ten minutes and sums it up;",
  "when waits, using no tokens, for a sound such as the doorbell, someone coming in (the user back",
  "at their desk, or someone they named, as anna_arrived), a thing coming into view, a custom",
  'event, or anything else a camera could show (see: "a package by the door", a small run each',
  "time the picture changes), then says a line, messages this session or does what it was left",
  "to do; learn learns the user's voice or face, or the face of someone they name; emit sets off",
  "the user's routines. Waits are Varys's, not this session's: when the user calls one off",
  '("never mind the doorbell"), cancel it with when, even if you didn\'t start it. Use them',
  "whenever they help the user: now to see if they are here, look when seeing helps, say for news",
  "they'd want now, ask for a decision you need. Speak for what is worth hearing, not every step.",
  "What you say is spoken: one or two plain sentences, no markdown or code.",
  "When the user isn't looking at this chat (away from the screen, or its window is behind",
  "another), they hear you only through Varys: when you finish something they'd want to know,",
  "say it, and when you need their decision to go on, ask. Varys holds a line for a pause or",
  "until they are back when that suits them better. The varys",
  "skill covers routines, adding devices of any make, setup and what Varys can sense.",
].join(" ");

const requestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/**
 * A short spoken name for the agent that connected, e.g. "Claude", from the name its MCP client
 * gives, which holds the agent's id or short name.
 */
export function askerName(
  clientName: unknown,
  kinds: readonly AgentKind[] = builtInAgents,
): string | undefined {
  if (typeof clientName !== "string") return undefined;
  const name = clientName.toLowerCase();
  return allSessionAgents(kinds).find(
    (kind) => name.includes(kind.id) || name.includes(kind.shortLabel.toLowerCase()),
  )?.shortLabel;
}

export interface McpServerOptions {
  client: ControlClient;
  version: string;
  /**
   * Whether the session lists itself with Varys, so Varys can name it and pass it the user's
   * words. Off by default and for Varys's own runs.
   */
  inbox?: boolean;
  /**
   * Whether the tools are those of a session the user opened, e.g. `emit`, rather than those of
   * one of Varys's own runs. On by default.
   */
  userSession?: boolean;
  /**
   * Whether the agent already has the user's own tools: a session the user opened, or one of
   * Varys's runs given them. Only then may it leave a wait something to do later with them. On by
   * default.
   */
  userTools?: boolean;
  /**
   * Whether Claude Code keeps every tool loaded instead of finding them with a search first,
   * which costs a whole step. On for Varys's own runs, whose answers often start with `look` or
   * `say`. The user's sessions keep only say, ask and now loaded, and find the rest.
   */
  alwaysLoad?: boolean;
  /** The session's folder, for its spoken name. */
  folder?: string;
  newId?: () => string;
  /** Finds the agent process this server runs under, e.g. Claude Code's. */
  harness?: () => Promise<Harness | undefined>;
  /** The agents Varys knows, to tell which one connected; the built-in ones by default. */
  kinds?: readonly AgentKind[];
  /** How often the session tells Varys it is still open. */
  heartbeatMs?: number;
  /** How long the agent waits for a tool call, in seconds, when it is known. */
  toolTimeoutSeconds?: number;
  /** Sends the agent a notification, such as a long call's progress; none are sent without it. */
  notify?: (message: Json) => void;
  /** How often a watch says how far it has got, for an agent that asked to hear. */
  progressEveryMs?: number;
}

export interface McpHandler {
  (message: unknown): Promise<Json | undefined>;
  /** Takes the session off Varys's list. */
  close(): Promise<void>;
}

/** The id of a request too broken to handle, so the error still answers it when it can. */
function idOf(message: unknown): string | number | null {
  if (typeof message !== "object" || message === null || !("id" in message)) return null;
  return typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
}

/** How often a watch says how far it has got. */
const progressEveryMs = 10_000;

/** The token a call asks to hear its progress by (MCP: `params._meta.progressToken`). */
function progressToken(params: Record<string, unknown> | undefined): string | number | undefined {
  const meta = params?._meta;
  if (typeof meta !== "object" || meta === null || !("progressToken" in meta)) return undefined;
  const token = meta.progressToken;
  return typeof token === "string" || typeof token === "number" ? token : undefined;
}

/**
 * Reports one call's progress by its token. MCP wants the count to go up with every report,
 * so a report that doesn't move it on still counts one up. Nothing is sent once the call ended.
 */
function progressReporter(
  token: string | number,
  notify: (message: Json) => void,
  everyMs: number,
): Progress & { end(): void } {
  let last: number | undefined;
  let ended = false;
  return {
    everyMs,
    report(message, done, total) {
      if (ended) return;
      const progress = last === undefined ? (done ?? 0) : Math.max(last + 1, done ?? 0);
      last = progress;
      notify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress,
          ...defined({ total }),
          message,
        },
      });
    },
    end() {
      ended = true;
    },
  };
}

/** Handles one JSON-RPC message and returns the response, or undefined for notifications. */
export function createMcpHandler(options: McpServerOptions): McpHandler {
  const id = (options.newId ?? randomUUID)();
  const folder = options.folder ?? process.cwd();
  const heartbeatMs = options.heartbeatMs ?? 30_000;
  const stopped = new AbortController();
  const userSession = options.userSession !== false;
  let from: string | undefined;
  let agent: AgentInfo | undefined;
  /** The name from the folder, and one the session picked for itself. */
  let baseName = "";
  let chosenName: string | undefined;
  let registration: Promise<{ harnessPid?: number; harness?: string }> | undefined;
  let checkedIn = false;
  /** Tool calls still running, by request id, so the agent can cancel one. */
  const running = new Map<string | number, AbortController>();

  /** The check-in on its way to Varys, which `close` waits for before checking out. */
  let checkingIn: Promise<unknown> = Promise.resolve();

  const checkIn = (name?: string, role?: string): Promise<string> => {
    const done = sendCheckIn(name, role);
    checkingIn = done.catch(() => {});
    return done;
  };

  const sendCheckIn = async (name?: string, role?: string): Promise<string> => {
    const self = agent as AgentInfo;
    const found = await (registration as NonNullable<typeof registration>);
    if (name !== undefined && name.trim() !== "") chosenName = name;
    // Not the name Varys handed back: after a restart, Varys adds the first task's words again.
    self.name = await options.client.checkIn({
      agent: { id: self.id, name: baseName },
      folder,
      ...defined({ harnessPid: found.harnessPid, harness: found.harness, name: chosenName, role }),
    });
    checkedIn = true;
    return self.name;
  };

  /** Whether this session's agent takes messages in a session the user opened. */
  const takesMessages = async (): Promise<boolean> => {
    if (registration === undefined) return false;
    const { harness } = await registration;
    const kinds = options.kinds ?? builtInAgents;
    const kind =
      findSessionAgent(harness, kinds) ??
      allSessionAgents(kinds).find((each) => each.shortLabel === from);
    return kind?.can.deliver === true;
  };

  /** Finds the agent's process, to join this session to its hooks' reports. */
  const register = async () => {
    const find =
      options.harness ?? (() => harnessOf(process.ppid, allSessionAgents(options.kinds)));
    const harness = await find().catch(() => undefined);
    return harness === undefined ? {} : { harnessPid: harness.pid, harness: harness.agent };
  };

  const heartbeat = async () => {
    while (!stopped.signal.aborted) {
      // Varys isn't running or restarted: the next beat lists the session again.
      await checkIn().catch(() => {});
      // Lets go of its abort listener after each beat: the session can stay open for days.
      await sleep(heartbeatMs, undefined, { signal: stopped.signal, ref: false }).catch(() => {});
    }
  };

  const handle = async (message: unknown): Promise<Json | undefined> => {
    const parsed = requestSchema.safeParse(message);
    if (!parsed.success) {
      return {
        jsonrpc: "2.0",
        id: idOf(message),
        error: { code: -32600, message: "Invalid request" },
      };
    }
    const { id: requestId, method, params } = parsed.data;
    if (requestId === undefined) {
      // The agent gave up on a call, e.g. the user pressed Esc: stop asking or watching.
      if (method === "notifications/cancelled") {
        const cancelled = params?.requestId;
        if (typeof cancelled === "string" || typeof cancelled === "number") {
          running.get(cancelled)?.abort();
        }
      }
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
            ? askerName(clientInfo.name, options.kinds)
            : undefined;
        if (options.inbox === true && registration === undefined) {
          baseName = agentName(from, folder);
          agent = { id, name: baseName };
          registration = register();
          void heartbeat();
        }
        const requested = params?.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && supportedVersions.includes(requested)
            ? requested
            : supportedVersions[0];
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "varys", version: options.version },
          ...(options.inbox === true ? { instructions: sessionInstructions } : {}),
        });
      }
      case "ping":
        return reply({});
      case "tools/list": {
        // Claude Code keeps a tool marked this way loaded instead of finding it by search: every
        // tool in Varys's own runs, and say, ask and now in the user's sessions.
        const offered = tools.filter((tool) => offeredTo(tool, userSession));
        return reply({
          tools: offered.map((tool) =>
            options.alwaysLoad === true || tool.upfront === true
              ? { ...toolListing(tool), _meta: { "anthropic/alwaysLoad": true } }
              : toolListing(tool),
          ),
        });
      }
      case "tools/call": {
        // MCP answers a call to a tool it doesn't list with a protocol error, not a result.
        if (!tools.some((tool) => tool.name === params?.name)) {
          return {
            jsonrpc: "2.0",
            id: requestId,
            error: { code: -32602, message: `Unknown tool: ${String(params?.name)}` },
          };
        }
        const call = new AbortController();
        running.set(requestId, call);
        const token = progressToken(params);
        const progress =
          token === undefined || options.notify === undefined
            ? undefined
            : progressReporter(token, options.notify, options.progressEveryMs ?? progressEveryMs);
        try {
          const result = await callTool(options.client, params?.name, params?.arguments, {
            from,
            agent,
            checkIn: registration === undefined ? undefined : checkIn,
            userSession,
            userTools: options.userTools !== false,
            takesMessages,
            signal: AbortSignal.any([call.signal, stopped.signal]),
            ...(options.toolTimeoutSeconds === undefined
              ? {}
              : { toolTimeoutSeconds: options.toolTimeoutSeconds }),
            ...defined({ progress }),
          });
          // Nobody waits for the answer to a cancelled call: MCP says to send none.
          return call.signal.aborted || stopped.signal.aborted ? undefined : reply(result);
        } finally {
          progress?.end();
          running.delete(requestId);
        }
      }
      default:
        return {
          jsonrpc: "2.0",
          id: requestId,
          error: { code: -32601, message: `Unknown method: ${method}` },
        };
    }
  };

  return Object.assign(handle, {
    close: async () => {
      // Also stops the calls still running: the agent that made them has gone.
      stopped.abort();
      // A check-in still on its way would list the session again after it left.
      await checkingIn;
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
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  // The agent closed its end, e.g. it quit: stop reading, so the session checks out.
  let open = true;
  const hangUp = () => {
    open = false;
    lines.close();
  };
  output.on("error", hangUp);
  const send = (message: Json | Json[]) => {
    if (!open) return;
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch {
      hangUp();
    }
  };
  const handle = createMcpHandler({ ...options, notify: options.notify ?? send });
  for await (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    // Requests run concurrently, so a slow `ask` doesn't hold up pings or other calls.
    const task = answer(handle, message).then((response) => {
      if (response !== undefined) send(response);
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await handle.close();
  await Promise.all(pending);
}

/**
 * The answer to one line: a message, or a batch of them (MCP 2025-03-26 has batches), which is
 * answered with a batch of the replies, or nothing when it held only notifications.
 */
async function answer(handle: McpHandler, message: unknown): Promise<Json | Json[] | undefined> {
  if (!Array.isArray(message)) return handle(message);
  if (message.length === 0) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  }
  const replies = (await Promise.all(message.map(handle))).filter(
    (reply): reply is Json => reply !== undefined,
  );
  return replies.length === 0 ? undefined : replies;
}
