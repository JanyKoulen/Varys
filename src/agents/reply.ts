import { z } from "zod";
import type { AgentError, AgentReply } from "../core/providers.js";
import type { CommandResult } from "./process.js";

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
        "What Varys says out loud, even when ok is false, in plain spoken sentences: the headline in a sentence or two, longer only when the user asked for detail. If a step failed or was refused, what couldn't be done and why. Empty only when there is nothing worth saying",
    },
  },
  required: ["ok", "spoken"],
  additionalProperties: false,
} as const;

export const replyInstructions = [
  "Varys started this run: it gives you, the user's agent, the microphone, camera and speaker",
  "on their computer.",
  "The user may also read or type in this chat; Varys may ask them out loud to allow a tool.",
  "To see the room, talk or ask, use the varys MCP tools (`look`, `say`, `ask`), which run",
  "without asking, rather than the shell.",
  "Never guess who the user means: before calling, messaging or emailing someone, look them up",
  "(Contacts, the profile, earlier messages) and ask if more than one person fits.",
  "Finish with the structured reply: `spoken` is read aloud to the user, word for word, so write",
  "it the way you would say it to a friend: the headline first, in a sentence or two, such as what",
  "you did or what you found. Leave out the detail, which stays in this chat for the user to read;",
  "they ask for more when they want it, and only then say more. No markdown, lists, links or file",
  "paths. Set `ok` to false if the task failed or there is nothing worth saying. `spoken` is said",
  "even when `ok` is false: when a step failed or was refused, say in one sentence what you",
  "couldn't do and why. Leave it empty only when there is nothing worth saying.",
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

const rateLimited = /\brate[ _-]?limit|\busage limit\b|\btoo many requests\b|\b429\b|\bquota\b/i;

// Whole phrases only: "login" alone is in "fixing the login form failed", which is no sign
// that the agent itself is logged out.
const loggedOut = new RegExp(
  [
    String.raw`\bnot (logged|signed) in\b`,
    String.raw`\b(log ?in|sign ?in|authentication) required\b`,
    String.raw`\bplease (log|sign) ?in\b`,
    String.raw`\b(log|sign) ?in again\b`,
    String.raw`\brun /login\b`,
    String.raw`\bauthentication[ _](failed|error)\b`,
    String.raw`\b(oauth |access )?token (has )?expired\b`,
    String.raw`\bfailed to authenticate\b`,
    String.raw`\bunauthori[sz]ed\b`,
    String.raw`\b401\b`,
    String.raw`\binvalid api key\b`,
    String.raw`\b(invalid|expired|missing) credentials\b`,
  ].join("|"),
  "i",
);

// The service turning down the model it was asked for: "The model `x` does not exist or you do
// not have access to it.", its code model_not_found, and a ChatGPT account's "The 'x' model is
// not supported when using Codex with a ChatGPT account."
const modelRejected = new RegExp(
  [
    String.raw`\bmodel_not_found\b`,
    String.raw`\bmodel \S+ does not exist\b`,
    String.raw`\bmodel is not supported\b`,
  ].join("|"),
  "i",
);

// The network failing under the agent: Claude Code's "API Error: Connection error.", Node's
// "fetch failed" and its codes, and Codex's "error sending request for url". A plain
// "connection error" can be any other connection, e.g. a script's database.
const offline = new RegExp(
  [
    String.raw`\bAPI Error: Connection error\b`,
    String.raw`^Connection error\.?$`,
    String.raw`\bfetch failed\b`,
    String.raw`\b(ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b`,
    String.raw`\berror sending request for url\b`,
  ].join("|"),
  "m",
);

/**
 * Best-effort classification of an agent's error text. Agents report most failures as text.
 * Give it the error alone (see `errorText`), never a whole transcript: the work an agent did
 * can mention logins or limits without being stopped by one.
 */
export function classifyFailure(text: string): AgentError {
  if (rateLimited.test(text)) return "rate_limit";
  if (loggedOut.test(text)) return "auth";
  if (modelRejected.test(text)) return "model";
  if (offline.test(text)) return "offline";
  return "crash";
}

/**
 * The reply for a run that never finished: `program` missing or failing to start, the run
 * stopped, or out of time. Undefined for a run that finished, whose output says how it went.
 */
export function unfinishedReply(result: CommandResult, program: string): AgentReply | undefined {
  if (result.spawnError !== undefined) {
    const missing = result.spawnError.code === "ENOENT";
    return {
      ok: false,
      spoken: "",
      error: "unavailable",
      detail: missing ? `${program} was not found on PATH` : result.spawnError.message,
    };
  }
  if (result.aborted) return { ok: false, spoken: "", error: "cancelled" };
  if (result.timedOut) return { ok: false, spoken: "", error: "timeout" };
  return undefined;
}

/** Last few lines of output, for logs. Never spoken. */
export function outputTail(text: string, lines = 5): string {
  return text.trim().split(/\r?\n/).slice(-lines).join("\n");
}

/**
 * Where a failed run's error is: the end of what it wrote to stderr, or the end of stdout for an
 * agent that writes its errors there and leaves stderr empty.
 */
export function errorText(stderr: string, stdout: string): string {
  return outputTail(stderr) || outputTail(stdout);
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
    // Once the field has closed, the rest of the reply is never read, so it is not kept.
    if (closed) return "";
    buffer += json;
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
