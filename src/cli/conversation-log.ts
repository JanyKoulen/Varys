/** Who said a line: the user, Varys, or a session or routine by name. */
export type Speaker = "you" | "varys" | (string & {});

export interface ConversationLine {
  /** Milliseconds since the epoch. */
  at: number;
  who: Speaker;
  text: string;
}

/** What was said lately, kept in memory only, for the terminal view. */
export interface ConversationLog {
  add(who: Speaker, text: string): void;
  /** Oldest first. */
  lines(): ConversationLine[];
}

const maxLines = 40;
const maxText = 1000;

export function createConversationLog(now: () => number = Date.now): ConversationLog {
  const lines: ConversationLine[] = [];
  return {
    add(who, text) {
      const flat = text.replace(/\s+/g, " ").trim();
      if (flat === "") return;
      lines.push({ at: now(), who, text: flat.slice(0, maxText) });
      lines.splice(0, Math.max(0, lines.length - maxLines));
    },
    lines: () => lines.map((line) => ({ ...line })),
  };
}

/** "backend", without the words of its first task or the folder it is in. */
export function speakerName(sessionName: string): string {
  return sessionName.split(", ")[0] ?? sessionName;
}
