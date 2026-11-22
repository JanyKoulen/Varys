import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { writePrivateFile } from "../core/files.js";

/**
 * The console shows the camera, pairs phones and speaks as Varys, so being on this computer is
 * not enough: another account on it, or any program it runs, could open localhost too. The link
 * Varys prints carries a key, as Jupyter's and Syncthing's do; the first visit trades it for a
 * cookie, and the page and its sockets need that cookie from then on.
 */

/** The link's query parameter that carries the key. */
export const CONSOLE_KEY_PARAM = "key";

/** The cookie that holds the key once the link was opened, so the address bar can drop it. */
export const CONSOLE_COOKIE = "varys-console";

/** 128 random bits, short enough for the link to fit on one line of the terminal view. */
const KEY_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

/** A year: the key stays the same across starts, so a console tab keeps working after one. */
const COOKIE_SECONDS = 365 * 24 * 60 * 60;

/** The console's key, kept in `file` (readable by the user only) so it survives a restart. */
export async function loadOrCreateConsoleKey(file: string): Promise<string> {
  const saved = await readFile(file, "utf8").then(
    (text) => text.trim(),
    () => "",
  );
  if (KEY_PATTERN.test(saved)) return saved;
  const key = randomBytes(16).toString("base64url");
  await writePrivateFile(file, `${key}\n`);
  return key;
}

/** Whether `given` is the key, compared in constant time. */
export function isConsoleKey(given: string | null | undefined, key: string): boolean {
  if (given === null || given === undefined) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(key));
}

function cookieValue(request: IncomingMessage): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const equals = part.indexOf("=");
    if (equals !== -1 && part.slice(0, equals).trim() === CONSOLE_COOKIE) {
      return part.slice(equals + 1).trim();
    }
  }
  return undefined;
}

/** Whether the request carries the console's cookie with the right key. */
export function hasConsoleCookie(request: IncomingMessage, key: string): boolean {
  return isConsoleKey(cookieValue(request), key);
}

/**
 * The Set-Cookie value that lets this browser in. Only Varys's own pages may read or send it:
 * not page scripts, and not requests another site starts.
 */
export function consoleCookie(key: string, secure: boolean): string {
  const flags = ["Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${COOKIE_SECONDS}`];
  if (secure) flags.push("Secure");
  return [`${CONSOLE_COOKIE}=${key}`, ...flags].join("; ");
}
