import { askFirstRules, messagingCheck, sendRules } from "../agents/claude-args.js";
import { hardToUndoPrograms, isShellTool } from "./approve.js";

// A wait the user let send one message ("when Anna gets here, text her the door's open") lets
// that one send through when it happens, without asking again (src/app/approvals.ts). Only a
// step that plainly does nothing but send counts: anything that might pay, order, delete or
// push, or that Varys can't see whole, is asked out loud as before.

/** Words in a tool's name or input that say money may move: such a step is never just a send. */
const moneyWords =
  /pay|purchas|checkout|order|buy|money|cash|transfer|wallet|invoice|charge|fund|donat|crypto|coin|wire|bank|card|iban|price|amount|currenc|cost|total|quantity/i;

/** The ask-first rules a tool name falls under, e.g. `mcp__*__send*` for `mcp__mail__send_email`. */
function rulesFor(toolName: string): string[] {
  return askFirstRules.filter((rule) => {
    if (!rule.startsWith("mcp__")) return false;
    const pattern = rule.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`^${pattern.join(".*")}$`).test(toolName);
  });
}

/** What the other ask-first rules for tools are about, e.g. "delete", "push", "pay". */
const otherWords = askFirstRules
  .filter((rule) => rule.startsWith("mcp__") && !sendRules.includes(rule))
  .map((rule) => rule.replace(/^mcp__\*__/, "").replace(/\*$/, ""));

/** Whether a tool's own name, past its server's, says it might do more than send. */
function namedForMore(toolName: string): boolean {
  const name = /^mcp__.+?__(.+)$/.exec(toolName)?.[1] ?? toolName;
  return moneyWords.test(toolName) || otherWords.some((word) => name.toLowerCase().includes(word));
}

/** Every key in a tool input, however deep. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...keysOf(item)]);
}

/** Every string in a tool input, however deep. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsOf);
}

/** A string or a list or object cut short to reach Varys (compactToolInput): it isn't all here. */
const cutShort = /… \((?:\d+ characters|\d+ more), sha256 [0-9a-f]{64}\)$/;

/** Whether an input's keys say only what a message needs, and none of them was left out. */
function plainInput(input: Record<string, unknown>): boolean {
  return keysOf(input).every((key) => key !== "…" && !moneyWords.test(key));
}

/**
 * Whether auto mode stopped a step only as a message to someone, by the name it gives the
 * check, e.g. "[Messaging People]", and nothing else such as a payment.
 */
export function stoppedAsMessage(reason: string): boolean {
  const tags = [...reason.matchAll(/\[([^\]]*)\]/g)].map((match) => (match[1] ?? "").trim());
  const named = tags.length > 0 ? tags : [reason.split(/[:\n]/)[0]?.trim() ?? ""];
  return (
    named.every((name) => name.toLowerCase() === messagingCheck.toLowerCase()) &&
    !moneyWords.test(reason)
  );
}

export interface PermissionAsk {
  toolName: string;
  toolInput: Record<string, unknown>;
  /** Why auto mode stopped the step, when it did. */
  stopped?: string;
  /** The hard-to-undo programs a shell command runs, found in the whole command. */
  programs?: readonly string[];
}

/**
 * Whether a permission question is about sending one message and nothing more: a tool named for
 * sending (the send rules of the ask-first rules), or a command auto mode stopped only as a
 * message to someone. A step that might also pay, order, delete or push isn't, and nor is a
 * stopped command Varys can't see whole or a stopped step it can't read, such as a click.
 */
export function isPlainSend({ toolName, toolInput, stopped, programs }: PermissionAsk): boolean {
  if (namedForMore(toolName) || !plainInput(toolInput)) return false;
  const rules = rulesFor(toolName);
  const namedToSend = rules.length > 0 && rules.every((rule) => sendRules.includes(rule));
  if (stopped === undefined) return namedToSend;
  if (!stoppedAsMessage(stopped)) return false;
  if (namedToSend) return true;
  // Otherwise only a command, which Varys can read: auto mode's word is all there is for how it
  // sends, so all of it must be in sight, run nothing hard to undo and say nothing of money. A
  // click or a script in a browser can't be read that way, so it is asked.
  if (!isShellTool(toolName)) return false;
  const command = typeof toolInput.command === "string" ? toolInput.command : "";
  const strings = stringsOf(toolInput);
  return (
    !strings.some((text) => cutShort.test(text) || moneyWords.test(text)) &&
    (programs ?? []).length === 0 &&
    hardToUndoPrograms(command, toolName).length === 0
  );
}
