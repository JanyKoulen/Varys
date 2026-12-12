import { isShellTool } from "./approve.js";

// The user's yes to a wait's one message ("when Anna gets here, text her the door's open") is a
// yes to the people it named. The send that uses it must go to them and nobody else: who it goes
// to is read from the step itself, and a step that names anyone else, or whose recipients can't
// be read, is asked out loud as before.

/** One person a message goes to: an email address or phone number, a name or handle, or both. */
interface Recipient {
  /** Lowercased, without a leading @ or #, spaces collapsed. */
  name?: string;
  /** `email:anna@example.com` or `phone:+46701234567` / `phone:0701234567`. */
  address?: string;
}

const emailPattern = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
/** An email address or phone number anywhere in a command. */
const addressesIn = /[^\s@<>,;'"`()]+@[^\s@<>,;'"`()]+\.[a-z]{2,}|\+?\d[\d\s().-]{5,}\d/gi;

/** A phone number's digits, with `+` for an international one, or undefined if it isn't one. */
function phoneDigits(text: string): string | undefined {
  const plain = text.replace(/[\s().-]/g, "").replace(/^00/, "+");
  const digits = plain.replace(/^\+/, "");
  if (!/^\d{7,15}$/.test(digits)) return undefined;
  return plain.startsWith("+") ? `+${digits}` : digits;
}

/** An email address or phone number, normalised, or undefined if the text is neither. */
function addressOf(text: string): string | undefined {
  const bare = text.trim().replace(/^(?:mailto|tel|sms):/i, "");
  if (emailPattern.test(bare)) return `email:${bare.toLowerCase()}`;
  const phone = phoneDigits(bare);
  return phone === undefined ? undefined : `phone:${phone}`;
}

function nameOf(text: string): string | undefined {
  const name = text.normalize("NFKC").trim().replace(/^[@#]/, "").replace(/\s+/g, " ");
  return name === "" ? undefined : name.toLowerCase();
}

/** "Anna Example <anna@example.com>" as its name and what is inside the brackets. */
function angled(text: string): [string, string | undefined] {
  const match = /^(.*?)\s*<([^<>]+)>\s*$/.exec(text.trim());
  if (match === null) return [text.trim(), undefined];
  return [(match[1] ?? "").replace(/^"|"$/g, "").trim(), (match[2] ?? "").trim()];
}

/** "Anna Example <anna@example.com>", "anna@example.com", "+46 70 123 45 67" or "Anna". */
function parse(text: string): Recipient {
  const [label, inside] = angled(text);
  const address = addressOf(inside ?? label);
  const name = address === undefined ? nameOf(inside ?? label) : inside && nameOf(label);
  return { ...(address === undefined ? {} : { address }), ...(name ? { name } : {}) };
}

/**
 * Whether a send's number is the one the user said yes to: the same digits, or the national
 * form of it (`070 …` for `+46 70 …`). Only a yes with its country code tells which country.
 */
function samePhone(yes: string, actual: string): boolean {
  if (yes === actual) return true;
  if (!yes.startsWith("+") || !/^0[1-9]/.test(actual)) return false;
  const local = actual.slice(1);
  const country = yes.length - 1 - local.length;
  return local.length >= 6 && country >= 1 && country <= 3 && yes.endsWith(local);
}

function sameAddress(yes: string, actual: string): boolean {
  if (yes.startsWith("phone:") && actual.startsWith("phone:"))
    return samePhone(yes.slice(6), actual.slice(6));
  return yes === actual;
}

/** Whether a recipient a send names is one the user said yes to. */
function approves(yes: Recipient, actual: Recipient): boolean {
  // An address must be the same address; a name or handle alone, the same name.
  if (actual.address !== undefined)
    return yes.address !== undefined && sameAddress(yes.address, actual.address);
  return actual.name !== undefined && actual.name === yes.name;
}

/** Input keys that name who a message goes to, e.g. `to`, `cc`, `phone_number`, `chat_id`. */
const recipientKey =
  /^(?:to|cc|bcc)s?$|recipient|email|phone|number|address|contact|handle|channel|chat|user|target|destination|participant|attendee|member/;
/** Who the message comes from: not a recipient. */
const senderKey = /from|sender/;
/** Keys that send into something Varys can't see the people of, such as a thread or a draft. */
const unseenKey = /thread|conversation|reply|messageid|parent|draft|^ts$|group/;

/** A key as compared: lowercase, without `_`, `-` or spaces. */
const plainKey = (key: string) => key.toLowerCase().replace(/[_\-\s]/g, "");

/** Every string or number in a value, however deep, as text. */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return value.split(/[,;]/);
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(textsOf);
}

/**
 * Who a tool's input sends to, from the keys that name recipients, or undefined when it can't
 * be told: none named, or it also sends into a thread or draft whose people aren't in sight.
 */
function recipientsInInput(input: Record<string, unknown>): string[] | undefined {
  const found: string[] = [];
  let unseen = false;
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return;
    for (const [key, item] of Object.entries(value)) {
      const plain = plainKey(key);
      if (senderKey.test(plain)) continue;
      if (unseenKey.test(plain)) unseen = true;
      else if (recipientKey.test(plain)) found.push(...textsOf(item));
      else walk(item);
    }
  };
  walk(input);
  const named = found.map((text) => text.trim()).filter((text) => text !== "");
  return unseen || named.length === 0 ? undefined : named;
}

/**
 * Who a step sends to, as far as Varys can read it: the recipient fields of a tool's input, or
 * the email addresses and phone numbers in a command. Undefined when it can't be told.
 */
export function recipientsOf(
  toolName: string,
  toolInput: Record<string, unknown>,
): string[] | undefined {
  if (!isShellTool(toolName)) return recipientsInInput(toolInput);
  const command = typeof toolInput.command === "string" ? toolInput.command : "";
  const found = command.match(addressesIn) ?? [];
  const addresses = found.filter((text) => addressOf(text) !== undefined);
  return addresses.length === 0 ? undefined : addresses;
}

/**
 * Whether a send goes only to people the user said yes to, e.g. "Anna Example
 * <anna@example.com>" or "+46 70 123 45 67". A send whose recipients can't be read isn't.
 */
export function sendsOnlyTo(
  { toolName, toolInput }: { toolName: string; toolInput: Record<string, unknown> },
  approved: readonly string[],
): boolean {
  const yes = approved.map(parse);
  const recipients = recipientsOf(toolName, toolInput) ?? [];
  return (
    recipients.length > 0 &&
    recipients.every((each) => yes.some((person) => approves(person, parse(each))))
  );
}

/** Who a wait's message goes to, as the user hears it: "Anna Example, anna@example.com". */
export function spokenRecipients(approved: readonly string[]): string {
  return approved
    .map((text) => {
      const [name, inside] = angled(text);
      return inside === undefined ? name : name === "" ? inside : `${name}, ${inside}`;
    })
    .join(" and ");
}
