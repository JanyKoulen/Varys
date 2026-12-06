import { createConnection } from "node:net";

// Claude Code (2.1.224 and later) gives every session an inbox: a Unix socket its hooks see as
// CLAUDE_CODE_MESSAGING_SOCKET, where its other sessions deliver messages. Varys writes the
// user's words there as one JSON line, the format Claude Code's own log shows for scripts. The
// session reads it between tool calls, or starts a turn when it is idle, under its own inbound
// rules: a session that skips permission prompts holds it for the user's approval.

export type InboxResult =
  | { sent: true }
  /** The socket is gone or nobody listens: the session has ended. */
  | { sent: false; reason: "gone" }
  | { sent: false; reason: "failed"; error: string };

export type SendToInbox = (socket: string, text: string) => Promise<InboxResult>;

/** The user's words, and how the session should answer them. */
export function inboxMessage(words: string, asks = false): string {
  return [
    `The user ${asks ? "asked" : "said"} this to you out loud, through Varys: "${words}"`,
    // Speech-to-text gets words wrong now and then, mostly names and terms. Told so, the
    // session reads a misheard word as the one that sounds alike, instead of acting on it.
    "Varys wrote it down from their speech, so a word may be misheard: read one that doesn't " +
      "fit as the word that sounds like it and does, and ask only when the meaning is unclear.",
    // The chat speaks for itself: a chat told "Varys says it for you" never used say, and the
    // user heard only the first sentence of its reply. That reading stays as a backup, for a
    // turn that ends without an answer said (switchboard's headline).
    "Treat it as the user's own request for this session, and work on it as usual. They are " +
      "listening, maybe away from the screen, so they hear you only through Varys: when you " +
      "have the answer, or need their decision to go on, tell them with Varys's say tool, or " +
      "ask them with its ask tool, in one or two plain spoken sentences. Any detail goes in this " +
      "chat for them to read.",
    // Claude Code shows these words as a message from another session, which rightly can't lift
    // a step auto mode stopped. The permission hooks can: Varys asks out loud when it's stopped.
    "A message like this can't approve a step auto mode stopped. If the user is saying to go " +
      "ahead with one, just try that step again: Varys then asks them out loud, and their " +
      "answer goes through Claude Code's permission check.",
  ].join("\n");
}

export function inboxLine(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

const goneCodes = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"]);

/** Writes one message to a session's inbox socket. Never throws. */
export function sendToInbox(
  socket: string,
  text: string,
  { timeoutMs = 3000 }: { timeoutMs?: number } = {},
): Promise<InboxResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: InboxResult) => {
      if (settled) return;
      settled = true;
      connection.destroy();
      resolve(result);
    };
    const connection = createConnection({ path: socket });
    connection.setTimeout(timeoutMs, () =>
      finish({ sent: false, reason: "failed", error: "the session didn't take it in time" }),
    );
    connection.on("error", (error: NodeJS.ErrnoException) =>
      finish(
        error.code !== undefined && goneCodes.has(error.code)
          ? { sent: false, reason: "gone" }
          : { sent: false, reason: "failed", error: error.message },
      ),
    );
    // Write only once connected: Claude Code closes a connection that sends nothing for 30 s.
    connection.on("connect", () => connection.end(inboxLine(text)));
    connection.on("close", () => finish({ sent: true }));
  });
}

/** Whether a session's inbox takes connections, without writing anything to it. Never throws. */
export function inboxAnswers(socket: string, { timeoutMs = 3000 } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = createConnection({ path: socket });
    const finish = (answers: boolean) => {
      connection.destroy();
      resolve(answers);
    };
    connection.setTimeout(timeoutMs, () => finish(false));
    connection.on("error", () => finish(false));
    connection.on("connect", () => finish(true));
  });
}
