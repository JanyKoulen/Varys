import { randomUUID } from "node:crypto";
import type { Agent } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";

/**
 * When the user hears a line one of their chats wants to say, without them having asked: now,
 * when they next come in, or when they check in ("what's new?").
 */
export type Moment = "now" | "back" | "asked";

/** A line a chat wants to say, unasked, and what Varys knows of the moment. */
export interface JudgedLine {
  /** The chat's spoken name, e.g. "website". */
  agent: string;
  text: string;
  /** Whether the chat gave it as news to say soon (reply), rather than progress (update). */
  soon: boolean;
}

export interface MomentContext {
  /** Varys's profile of the user; "" when there is none. */
  profile: string;
  /** e.g. "Monday 21:40". */
  clock: string;
  /** The live picture of the room, as the `now` tool gives it. */
  room: string;
}

/**
 * The few lines that ask Claude, in Varys General, when the user hears a line: from what the
 * profile says about them and what the room shows now. It answers with one word.
 */
export function judgePrompt(line: JudgedLine, context: MomentContext): string {
  const shown = (text: string) => text.replaceAll("<", "‹").replaceAll(">", "›");
  return [
    `One of the user's agent chats, "${shown(line.agent)}", wants to tell them this out loud through Varys's speaker, without them having asked just now:`,
    `<line>${shown(line.text)}</line>`,
    line.soon
      ? "The chat gave it as news to say soon."
      : "The chat gave it as progress, to say at a pause.",
    "",
    `It is ${context.clock}. What Varys's senses show now:`,
    `<room>${shown(context.room)}</room>`,
    "",
    "What Varys knows about the user:",
    `<profile>${shown(context.profile === "" ? "(nothing yet)" : context.profile)}</profile>`,
    "",
    "Decide when they hear it, the way a thoughtful assistant would. Use common sense about the time, what the room shows and what kind of news it is, and follow whatever the profile says about when they want to hear from their chats, which wins over your own guess:",
    "- now: say it now: they need to decide something for the chat to go on, it is what they were waiting for, or it is worth breaking in for at this moment.",
    "- back: keep it until they next walk into the room, as they aren't here to hear it.",
    "- asked: keep it until they ask what's new: progress, or news that can wait while they relax, sleep, have company or focus on something else.",
    "Answer with just that one word: now, back or asked.",
  ].join("\n");
}

/** The moment in Claude's answer, or undefined when it names none. */
export function parseMoment(answer: string): Moment | undefined {
  const word = /\b(now|back|asked)\b/i.exec(answer)?.[1]?.toLowerCase();
  return word === "now" || word === "back" || word === "asked" ? word : undefined;
}

export interface MomentJudgeParts {
  agent: Agent;
  profile: () => Promise<string>;
  /** The live picture of the room, e.g. from `now`. */
  room: () => string;
  clock: () => string;
  log: (line: string) => void;
  timeoutMs?: number;
}

/**
 * Asks Claude when the user hears a line: common sense about the moment, and what the profile
 * says they want. Resolves undefined when the run fails or says nothing clear: the line is then
 * said as it would be without a judge.
 */
export function createMomentJudge(
  parts: MomentJudgeParts,
): (line: JudgedLine) => Promise<Moment | undefined> {
  return async (line) => {
    const profile = (await parts.profile().catch(() => "")).trim();
    const prompt = judgePrompt(line, { profile, clock: parts.clock(), room: parts.room() });
    try {
      const reply = await parts.agent.run({
        runId: randomUUID(),
        prompt,
        tools: [],
        persist: false,
        timeoutMs: parts.timeoutMs ?? 20_000,
        maxTurns: 3,
      });
      const moment = reply.ok || reply.spoken !== "" ? parseMoment(reply.spoken) : undefined;
      if (moment === undefined) {
        parts.log(
          `couldn't judge when to say ${line.agent}'s line: ${reply.detail ?? "no clear answer"}`,
        );
      }
      return moment;
    } catch (error) {
      parts.log(`couldn't judge when to say ${line.agent}'s line: ${errorMessage(error)}`);
      return undefined;
    }
  };
}
