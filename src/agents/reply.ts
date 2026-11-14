import { z } from "zod";
import type { AgentError } from "../core/providers.js";

/** The shape both agents are asked to finish with. Codex requires `additionalProperties: false`. */
export const replyJsonSchema = {
  type: "object",
  properties: {
    ok: {
      type: "boolean",
      description: "false if the task failed or there is nothing worth saying",
    },
    spoken: {
      type: "string",
      description:
        "What Varys says out loud, in plain spoken sentences: the headline in a sentence or two, longer only when the user asked for detail",
    },
  },
  required: ["ok", "spoken"],
  additionalProperties: false,
} as const;

export const replyInstructions = [
  "You are running for Varys, a voice assistant on the user's computer.",
  "The user may also read or type in this chat; Varys may ask them out loud to allow a tool.",
  "To see the room, talk or ask, use the varys MCP tools (`look`, `say`, `ask`), which run",
  "without asking, rather than the shell.",
  "Never guess who the user means: before calling, messaging or emailing someone, look them up",
  "(Contacts, the profile, earlier messages) and ask if more than one person fits.",
  "Finish with the structured reply: `spoken` is read aloud to the user, word for word, so write",
  "it the way you would say it to a friend: the headline first, in a sentence or two, such as what",
  "you did or what you found. Leave out the detail, which stays in this chat for the user to read;",
  "they ask for more when they want it, and only then say more. No markdown, lists, links or file",
  "paths. Set `ok` to false if the task failed or there is nothing worth saying.",
].join(" ");

/**
 * The reply instructions for a user who speaks `language` with Varys, such as "Swedish": the
 * spoken answer is written in it. Without one, Varys speaks English.
 */
export function replyInstructionsIn(language?: string): string {
  return language === undefined
    ? replyInstructions
    : `${replyInstructions} The user speaks ${language} with Varys, so write \`spoken\` in ${language}.`;
}

const structuredReply = z.object({ ok: z.boolean(), spoken: z.string() });

export type StructuredReply = z.infer<typeof structuredReply>;

/** Accepts the reply as an object or as JSON text. */
export function parseStructuredReply(value: unknown): StructuredReply | undefined {
  let candidate = value;
  if (typeof value === "string") {
    try {
      candidate = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const result = structuredReply.safeParse(candidate);
  return result.success ? result.data : undefined;
}

/**
 * What an agent's last message says: the structured reply when it wrote one, else the message
 * as it stands, which is an answer when there is anything in it.
 */
export function finalReply(lastMessage: string): StructuredReply {
  const structured = parseStructuredReply(lastMessage);
  if (structured !== undefined) {
    return { ok: structured.ok, spoken: clampSpoken(structured.spoken) };
  }
  return { ok: lastMessage.trim() !== "", spoken: clampSpoken(lastMessage) };
}

/** About a minute of speech: room for a real answer, not for reading out a document. */
const maxSpokenLength = 1200;

export function clampSpoken(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= maxSpokenLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxSpokenLength - 1).trimEnd()}…`;
}

/** Best-effort classification of an agent's error text. Agents report most failures as text. */
export function classifyFailure(text: string): AgentError {
  if (/rate.?limit|usage limit|too many requests|\b429\b|quota/i.test(text)) {
    return "rate_limit";
  }
  if (
    /not logged in|log ?in|authenticat|unauthori[sz]ed|\b401\b|invalid api key|credentials/i.test(
      text,
    )
  ) {
    return "auth";
  }
  return "crash";
}

/** Last few lines of output, for logs. Never spoken. */
export function outputTail(text: string, lines = 5): string {
  return text.trim().split(/\r?\n/).slice(-lines).join("\n");
}

/**
 * Reads the `spoken` text out of the structured reply while its JSON is still being written:
 * each call takes the next piece of JSON and returns the newly written part of `spoken`. An
 * escape cut in half waits for the next piece.
 */
export function createSpokenFieldReader(): (json: string) => string {
  let buffer = "";
  let at = -1;
  let closed = false;
  return (json) => {
    buffer += json;
    if (closed) return "";
    if (at === -1) {
      const start = /"spoken"\s*:\s*"/.exec(buffer);
      if (start === null) return "";
      at = start.index + start[0].length;
    }
    let text = "";
    while (at < buffer.length) {
      const char = buffer[at] ?? "";
      if (char === '"') {
        closed = true;
        break;
      }
      if (char !== "\\") {
        text += char;
        at += 1;
        continue;
      }
      const escaped = buffer[at + 1];
      if (escaped === undefined) break;
      if (escaped === "u") {
        const hex = buffer.slice(at + 2, at + 6);
        if (hex.length < 4) break;
        text += String.fromCharCode(Number.parseInt(hex, 16));
        at += 6;
        continue;
      }
      text += jsonEscapes[escaped] ?? escaped;
      at += 2;
    }
    return text;
  };
}

const jsonEscapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };
