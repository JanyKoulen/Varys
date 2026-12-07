import { createHash } from "node:crypto";
import { z } from "zod";

// People the user names, such as "Anna", whose faces Varys remembers when the user asks. A name
// is said and shown as the user gave it, and goes by a key of plain lowercase letters (`anna`)
// wherever it must be an id, such as the event `anna_arrived` when the camera sees Anna come. A
// name in another script, such as "李娜", goes by a short hash of it instead: `p_5d41ab`.

/** Letters that don't come apart into a plain letter and an accent. */
const plainLetters: Record<string, string> = {
  ø: "o",
  æ: "ae",
  œ: "oe",
  ß: "ss",
  ł: "l",
  đ: "d",
  ð: "d",
  þ: "th",
  ı: "i",
};

/**
 * The key a name goes by: "anna" for "Anna", "asa" for "Åsa", "mary_jane" for "Mary Jane". Letters
 * of other scripts can't be part of a key, so a short hash of the name stands for them, and two
 * names that differ only there don't share one: "p_5d41ab" for "李娜", "li_8c2e10" for "李 Li".
 */
export function personKey(name: string): string {
  const plain = name
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[øæœßłđðþı]/g, (letter) => plainLetters[letter] ?? letter);
  const latin = plain
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40)
    .replace(/_+$/, "");
  const otherScripts = /[^a-z0-9\s'.-]/u.test(plain);
  if (!otherScripts && /^[a-z]/.test(latin)) return latin;
  const hash = createHash("sha1").update(plain.replace(/\s+/g, " ")).digest("hex").slice(0, 6);
  return `${/^[a-z]/.test(latin) ? latin : "p"}_${hash}`;
}

/** A person's name as the user gives it, e.g. "Anna" or "Mary-Jane". */
export const personNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^\p{L}[\p{L}\p{M}' .-]*$/u, "a name is letters, e.g. Anna");

/** The event when someone the user named comes into a camera's view, e.g. `anna_arrived`. */
export function personArrivedEvent(name: string): string {
  return `${personKey(name)}_arrived`;
}

/** The data of an arrival event the camera sent, e.g. "Anna, 82% sure". */
export function personSighting(name: string, score: number): string {
  return `${name}, ${Math.round(score * 100)}% sure`;
}

/**
 * What an arrival event says happened, e.g. "saw Anna arrive" with the detail "82% sure";
 * undefined for an event that isn't one, as its data names someone else or nobody.
 */
export function personEventText(
  event: string,
  data: string | undefined,
): { text: string; detail: string } | undefined {
  const [, name, sure] = /^(.{1,40}), (\d{1,3}% sure)$/u.exec(data ?? "") ?? [];
  if (name === undefined || sure === undefined) return undefined;
  if (!personNameSchema.safeParse(name).success || personArrivedEvent(name) !== event) {
    return undefined;
  }
  return { text: `saw ${name} arrive`, detail: sure };
}
