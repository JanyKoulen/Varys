import { mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

// Varys's side of the user's OpenCode sessions, run inside OpenCode by Varys's plugin
// (./plugin.ts). OpenCode has no command hooks, so the plugin tells Varys what each session does
// in the words of Claude Code's hooks, which `varys notify` reads: a session starting, a prompt,
// a finished turn, a question for the user, the session ending. It also gives each session an
// inbox like Claude Code's own: a Unix socket that takes one JSON line,
// `{"type":"user","message":{"role":"user","content":"…"}}`, and passes its words to the session
// as the user's next message. Varys learns the socket from VARYS_INBOX.
// When a session asks the user to allow a step, the plugin asks "Allow?" out loud through
// `varys approve`, as Claude Code's PermissionRequest hook does, and answers OpenCode's prompt
// with what the user said. Without a clear answer the prompt stays on screen, and an answer
// given there first stops the spoken question.

/** What the plugin tells `varys notify`, in Claude Code's hook words. */
export interface Report {
  hook_event_name:
    | "SessionStart"
    | "UserPromptSubmit"
    | "Stop"
    | "StopFailure"
    | "Notification"
    | "SessionEnd";
  session_id: string;
  cwd?: string;
  prompt?: string;
  last_assistant_message?: string;
  notification_type?: string;
  message?: string;
}

/** Runs `varys notify` with a report, the inbox in its environment; resolves with what it printed. */
export type Notify = (report: Report, inbox?: string) => Promise<string>;

/** A step to allow, in the words of Claude Code's PermissionRequest hook, which `varys approve` reads. */
export interface ApprovalRequest {
  hook_event_name: "PermissionRequest";
  session_id: string;
  cwd: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
}

/** Runs `varys approve` until it prints its answer or `signal` aborts; resolves with what it printed. */
export type Approve = (request: ApprovalRequest, signal: AbortSignal) => Promise<string>;

/** OpenCode's answers to a permission prompt. */
type PermissionResponse = "once" | "always" | "reject";

interface TextPart {
  type: string;
  text?: string;
  synthetic?: boolean;
  ignored?: boolean;
}

interface MessageInfo {
  role: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
}

/** The parts of OpenCode's SDK client the bridge uses. */
export interface OpenCodeClient {
  session: {
    get(options: {
      path: { id: string };
    }): Promise<{ data?: { directory?: string; parentID?: string } | undefined }>;
    messages(options: {
      path: { id: string };
    }): Promise<{ data?: { info: MessageInfo; parts: TextPart[] }[] | undefined }>;
    promptAsync(options: {
      path: { id: string };
      body: {
        parts: { type: "text"; text: string }[];
        agent?: string;
        model?: { providerID: string; modelID: string };
      };
    }): Promise<unknown>;
  };
  /** Answers a permission prompt. */
  postSessionIdPermissionsPermissionId(options: {
    path: { id: string; permissionID: string };
    body: { response: PermissionResponse };
  }): Promise<unknown>;
}

/** The OpenCode events the bridge follows; it ignores every other one. */
export type OpenCodeEvent =
  | {
      type: "session.created";
      properties: { info: { id: string; directory: string; parentID?: string } };
    }
  | { type: "session.deleted"; properties: { info: { id: string } } }
  | { type: "session.idle"; properties: { sessionID: string } }
  | { type: "session.error"; properties: { sessionID?: string; error?: { name?: string } } }
  | { type: "permission.asked"; properties: PermissionAsked }
  | { type: "permission.replied"; properties: { sessionID: string; requestID: string } }
  | { type: "permission.updated"; properties: { sessionID: string; title?: string } }
  | {
      type: "question.asked";
      properties: { sessionID: string; questions?: { question?: string }[] };
    }
  | { type: string; properties?: unknown };

/** OpenCode's `permission.asked`: the kind of step (`bash`, `edit`, …) and what it touches. */
export interface PermissionAsked {
  id: string;
  sessionID: string;
  permission?: string;
  patterns?: string[];
  metadata?: Record<string, unknown>;
}

export interface BridgeOptions {
  client: OpenCodeClient;
  /** The folder OpenCode works in, for a session that doesn't say its own. */
  directory: string;
  /** Where the sessions' inbox sockets go, e.g. ~/.varys/inbox. Undefined: no inboxes. */
  inboxFolder: string | undefined;
  notify: Notify;
  /** Asks the user out loud to allow a step. Undefined: the prompt is only on screen. */
  approve?: Approve;
}

export interface Bridge {
  event(input: { event: OpenCodeEvent }): Promise<void>;
  /** OpenCode's `chat.message` hook: the user sent a message. */
  chatMessage(input: { sessionID: string }, output: { parts: TextPart[] }): Promise<void>;
  /** OpenCode's `experimental.chat.system.transform` hook: what Varys told the session at start. */
  system(input: { sessionID?: string }, output: { system: string[] }): Promise<void>;
  /** OpenCode is closing: every session ends. */
  dispose(): Promise<void>;
}

interface OpenSession {
  cwd: string;
  inbox?: { path: string; server: Server };
  /** What `varys notify` said to tell the session when it started, if Varys is running. */
  context?: string;
}

/** The words of a message, without what OpenCode added itself. */
function wordsOf(parts: readonly TextPart[]): string {
  return parts
    .filter((part) => part.type === "text" && part.synthetic !== true && part.ignored !== true)
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

/** The words a line on the inbox carries; undefined for anything else. */
export function inboxWords(line: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { type, message } = parsed as { type?: unknown; message?: { content?: unknown } };
    const content = message?.content;
    return type === "user" && typeof content === "string" && content.trim() !== ""
      ? content
      : undefined;
  } catch {
    return undefined;
  }
}

/** The context a SessionStart answer adds, in Claude Code's form; undefined if none. */
export function startContext(answer: string): string | undefined {
  try {
    const parsed = JSON.parse(answer) as { hookSpecificOutput?: { additionalContext?: unknown } };
    const context = parsed.hookSpecificOutput?.additionalContext;
    return typeof context === "string" && context !== "" ? context : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A step OpenCode asks to allow, as the Claude Code tool call Varys knows how to say out loud:
 * `bash` with `npm test` is Bash running `npm test`.
 */
export function inClaudeToolTerms(asked: PermissionAsked): {
  tool_name: string;
  tool_input: Record<string, unknown>;
} {
  const metadata = asked.metadata ?? {};
  const text = (...keys: string[]) => {
    for (const key of keys) {
      const value = metadata[key];
      if (typeof value === "string" && value !== "") return value;
    }
    return asked.patterns?.join(", ") || undefined;
  };
  const tool = (name: string, key: string, value: string | undefined) => ({
    tool_name: name,
    tool_input: value === undefined ? {} : { [key]: value },
  });
  switch (asked.permission) {
    case "bash":
      return {
        tool_name: "Bash",
        tool_input: {
          ...tool("Bash", "command", text("command")).tool_input,
          ...(typeof metadata.description === "string"
            ? { description: metadata.description }
            : {}),
        },
      };
    case "read":
      return tool("Read", "file_path", text("filepath", "filePath"));
    case "edit":
    case "write":
    case "patch":
      return tool("Edit", "file_path", text("filepath", "filePath"));
    case "webfetch":
      return tool("WebFetch", "url", text("url"));
    case "websearch":
      return tool("WebSearch", "query", text("query"));
    default:
      // Said as "use external directory", "use varys say".
      return { tool_name: (asked.permission ?? "a tool").replace(/_/g, " "), tool_input: {} };
  }
}

/** OpenCode's answer for what `varys approve` printed; undefined leaves the prompt on screen. */
export function permissionResponse(printed: string): PermissionResponse | undefined {
  try {
    const parsed = JSON.parse(printed) as {
      hookSpecificOutput?: { decision?: { behavior?: unknown } };
    };
    const behavior = parsed.hookSpecificOutput?.decision?.behavior;
    return behavior === "allow" ? "once" : behavior === "deny" ? "reject" : undefined;
  } catch {
    return undefined;
  }
}

export function createBridge(options: BridgeOptions): Bridge {
  const { client, notify } = options;
  const sessions = new Map<string, Promise<OpenSession | undefined>>();
  /** Sessions Varys leaves alone: a subagent's work belongs to the session that started it. */
  const skipped = new Set<string>();
  /** Steps being asked about out loud, by OpenCode's request id. */
  const asking = new Map<string, { sessionID: string; stop: AbortController }>();

  /** Stops asking out loud: the prompt was answered, or its session is gone. */
  const stopAsking = (which: (sessionID: string, requestID: string) => boolean) => {
    for (const [requestID, each] of asking) {
      if (which(each.sessionID, requestID)) {
        each.stop.abort();
        asking.delete(requestID);
      }
    }
  };

  /** Asks "Allow?" out loud and answers OpenCode's prompt with what the user said. */
  const askAloud = async (asked: PermissionAsked, approve: Approve) => {
    const open = await session(asked.sessionID);
    if (open === undefined || asking.has(asked.id)) return;
    const stop = new AbortController();
    asking.set(asked.id, { sessionID: asked.sessionID, stop });
    try {
      const printed = await approve(
        {
          hook_event_name: "PermissionRequest",
          session_id: asked.sessionID,
          cwd: open.cwd,
          ...inClaudeToolTerms(asked),
        },
        stop.signal,
      );
      const response = permissionResponse(printed);
      if (stop.signal.aborted || response === undefined) return;
      await client.postSessionIdPermissionsPermissionId({
        path: { id: asked.sessionID, permissionID: asked.id },
        body: { response },
      });
    } finally {
      if (asking.get(asked.id)?.stop === stop) asking.delete(asked.id);
    }
  };

  /** Passes words from the inbox to the session, with the agent and model it last used. */
  const prompt = async (sessionID: string, text: string) => {
    const messages = (await client.session.messages({ path: { id: sessionID } })).data ?? [];
    const last = messages.findLast((message) => message.info.role === "user")?.info;
    await client.session.promptAsync({
      path: { id: sessionID },
      body: {
        parts: [{ type: "text", text }],
        ...(last?.agent === undefined ? {} : { agent: last.agent }),
        ...(last?.model === undefined ? {} : { model: last.model }),
      },
    });
  };

  const openInbox = async (sessionID: string): Promise<OpenSession["inbox"]> => {
    // The id goes into a file name that is later removed: only letters, digits, _ and -.
    if (options.inboxFolder === undefined || !/^[\w-]+$/.test(sessionID)) return undefined;
    await mkdir(options.inboxFolder, { recursive: true, mode: 0o700 });
    const path = join(options.inboxFolder, `opencode-${sessionID}.sock`);
    // One left by an OpenCode that didn't close cleanly.
    await rm(path, { force: true });
    const server = createServer((connection) => {
      let text = "";
      connection.setEncoding("utf8");
      connection.on("data", (chunk) => {
        text += chunk;
      });
      connection.on("error", () => {});
      connection.on("end", () => {
        connection.end();
        for (const line of text.split("\n")) {
          const words = inboxWords(line);
          if (words !== undefined) void prompt(sessionID, words).catch(() => {});
        }
      });
    });
    return new Promise((resolve) => {
      server.once("error", () => resolve(undefined));
      server.listen(path, () => resolve({ path, server }));
    });
  };

  /** The session as Varys knows it, telling Varys it started the first time it is seen. */
  const session = (sessionID: string, known?: { directory: string; parentID?: string }) => {
    if (skipped.has(sessionID)) return Promise.resolve(undefined);
    let open = sessions.get(sessionID);
    if (open === undefined) {
      open = (async () => {
        const info = known ?? (await client.session.get({ path: { id: sessionID } })).data;
        if (info?.parentID !== undefined) {
          skipped.add(sessionID);
          sessions.delete(sessionID);
          return undefined;
        }
        const cwd = info?.directory ?? options.directory;
        const inbox = await openInbox(sessionID);
        const answer = await notify(
          { hook_event_name: "SessionStart", session_id: sessionID, cwd },
          inbox?.path,
        );
        const context = startContext(answer);
        return {
          cwd,
          ...(inbox === undefined ? {} : { inbox }),
          ...(context === undefined ? {} : { context }),
        };
      })().catch(() => undefined);
      sessions.set(sessionID, open);
    }
    return open;
  };

  /** Tells Varys about an open session, with its folder and inbox. */
  const report = async (sessionID: string, details: Omit<Report, "session_id" | "cwd">) => {
    const open = await session(sessionID);
    if (open === undefined) return;
    await notify({ ...details, session_id: sessionID, cwd: open.cwd }, open.inbox?.path);
  };

  const end = async (sessionID: string) => {
    stopAsking((each) => each === sessionID);
    const open = await sessions.get(sessionID);
    sessions.delete(sessionID);
    skipped.delete(sessionID);
    if (open === undefined) return;
    open.inbox?.server.close();
    if (open.inbox !== undefined) await rm(open.inbox.path, { force: true });
    await notify({ hook_event_name: "SessionEnd", session_id: sessionID, cwd: open.cwd });
  };

  /** The text of the session's last answer. */
  const lastAnswer = async (sessionID: string): Promise<string | undefined> => {
    const messages = (await client.session.messages({ path: { id: sessionID } })).data ?? [];
    const last = messages.findLast((message) => message.info.role === "assistant");
    const words = last === undefined ? "" : wordsOf(last.parts);
    return words === "" ? undefined : words;
  };

  // Never let Varys break OpenCode: every failure is dropped.
  const quietly =
    <Args extends unknown[]>(run: (...args: Args) => Promise<void>) =>
    (...args: Args): Promise<void> =>
      run(...args).catch(() => {});

  return {
    event: quietly(async ({ event }) => {
      const properties = (event.properties ?? {}) as Record<string, unknown>;
      switch (event.type) {
        case "session.created": {
          const { info } = properties as {
            info: { id: string; directory: string; parentID?: string };
          };
          await session(info.id, info);
          return;
        }
        case "session.deleted":
          await end((properties as { info: { id: string } }).info.id);
          return;
        case "session.idle": {
          const { sessionID } = properties as { sessionID: string };
          const answer = await lastAnswer(sessionID);
          await report(sessionID, {
            hook_event_name: "Stop",
            ...(answer === undefined ? {} : { last_assistant_message: answer }),
          });
          return;
        }
        case "session.error": {
          const { sessionID, error } = properties as {
            sessionID?: string;
            error?: { name?: string };
          };
          // The user stopped the turn: nothing to say.
          if (sessionID === undefined || error?.name === "MessageAbortedError") return;
          await report(sessionID, { hook_event_name: "StopFailure" });
          return;
        }
        // OpenCode asks the user to allow a step. Current versions (1.19) say `permission.asked`,
        // with the kind of step and the patterns it touches; older ones `permission.updated`.
        case "permission.asked":
        case "permission.updated": {
          const asked = properties as unknown as PermissionAsked & { title?: string };
          const message =
            asked.title ?? [asked.permission, ...(asked.patterns ?? [])].filter(Boolean).join(" ");
          await report(asked.sessionID, {
            hook_event_name: "Notification",
            notification_type: "permission_prompt",
            ...(message === "" ? {} : { message }),
          });
          // Not awaited: OpenCode waits for this hook before its next event, which may be the
          // user answering on screen.
          if (event.type === "permission.asked" && options.approve !== undefined) {
            void askAloud(asked, options.approve).catch(() => {});
          }
          return;
        }
        // The prompt was answered, on screen or by Varys: stop asking about it out loud.
        case "permission.replied": {
          const { requestID } = properties as { requestID: string };
          stopAsking((_, each) => each === requestID);
          return;
        }
        // OpenCode's question tool: the session waits for the user's choice.
        case "question.asked": {
          const { sessionID, questions } = properties as {
            sessionID: string;
            questions?: { question?: string }[];
          };
          const question = questions?.[0]?.question;
          await report(sessionID, {
            hook_event_name: "Notification",
            notification_type: "elicitation_dialog",
            ...(question === undefined || question === "" ? {} : { message: question }),
          });
          return;
        }
      }
    }),
    chatMessage: quietly(async (input, output) => {
      const words = wordsOf(output.parts);
      await report(input.sessionID, {
        hook_event_name: "UserPromptSubmit",
        ...(words === "" ? {} : { prompt: words }),
      });
    }),
    system: quietly(async (input, output) => {
      if (input.sessionID === undefined) return;
      const context = (await sessions.get(input.sessionID))?.context;
      if (context !== undefined) output.system.push(context);
    }),
    dispose: quietly(async () => {
      await Promise.all([...sessions.keys()].map((id) => end(id)));
    }),
  };
}
