/** Who said a line: the user, Varys, or a session or routine by name. */
export type Speaker = "you" | "varys" | (string & {});

/**
 * What a line is in the flow: said out loud (the default), words Varys sent to a session, a task
 * Varys started, or a question asked of the user.
 */
export type LineKind = "said" | "sent" | "started" | "asked";

export interface ConversationLine {
  /** Milliseconds since the epoch. */
  at: number;
  who: Speaker;
  text: string;
  kind?: LineKind;
  /** Who words were sent to, for a "sent" line, or where a task started. */
  to?: string;
  /** The folder a task started in, or of the session words were sent to. */
  folder?: string;
  /** Which chat it went into, e.g. "new chat" or "your chat". */
  chat?: string;
}

/** What was said lately, kept in memory only, for the terminal view. */
export interface ConversationLog {
  add(
    who: Speaker,
    text: string,
    kind?: LineKind,
    to?: string,
    folder?: string,
    chat?: string,
  ): void;
  /** Oldest first. */
  lines(): ConversationLine[];
}

const maxLines = 40;
const maxText = 1000;

export function createConversationLog(now: () => number = Date.now): ConversationLog {
  const lines: ConversationLine[] = [];
  return {
    add(who, text, kind, to, folder, chat) {
      const flat = text.replace(/\s+/g, " ").trim();
      if (flat === "") return;
      lines.push({
        at: now(),
        who,
        text: flat.slice(0, maxText),
        ...(kind === undefined || kind === "said" ? {} : { kind }),
        ...(to === undefined ? {} : { to }),
        ...(folder === undefined ? {} : { folder }),
        ...(chat === undefined ? {} : { chat }),
      });
      lines.splice(0, Math.max(0, lines.length - maxLines));
    },
    lines: () => lines.map((line) => ({ ...line })),
  };
}

/**
 * "backend", without the words of its first task or the folder it is in; "Varys chat" for "your
 * Varys chat", which is short enough for the view's column.
 */
export function speakerName(sessionName: string): string {
  return (sessionName.split(", ")[0] ?? sessionName).replace(/^your\s+/i, "");
}
