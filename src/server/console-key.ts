import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { CONSOLE_KEY_PATTERN, keyInProtocols } from "../console/protocol.js";
import { writePrivateFile } from "../core/files.js";

/**
 * The console shows the camera, pairs phones and speaks as Varys, so being on this computer is
 * not enough: another account on it, or any program it runs, could open localhost too. The link
 * Varys prints carries a key, as Jupyter's and Syncthing's do. The page keeps it in its own
 * storage, which browsers keep apart for each port, and its sockets carry it; a cookie would go
 * to every server on localhost the browser visits.
 */

/** The console's key, kept in `file` (readable by the user only) so it survives a restart. */
export async function loadOrCreateConsoleKey(file: string): Promise<string> {
  const saved = await readFile(file, "utf8").then(
    (text) => text.trim(),
    () => "",
  );
  if (CONSOLE_KEY_PATTERN.test(saved)) return saved;
  // 128 random bits, short enough for the link to fit on one line of the terminal view.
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

/** Whether a WebSocket upgrade carries the key among its subprotocols, as the console's do. */
export function carriesConsoleKey(request: IncomingMessage, key: string): boolean {
  return isConsoleKey(keyInProtocols(request.headers["sec-websocket-protocol"]), key);
}
