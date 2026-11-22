import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consoleCookie,
  hasConsoleCookie,
  isConsoleKey,
  loadOrCreateConsoleKey,
} from "../../src/server/console-key.js";

describe("the console's key", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-console-key-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("is made once, readable by the user only, and kept across starts", async () => {
    const file = join(dir, "console-key");
    const key = await loadOrCreateConsoleKey(file);
    expect(key).toMatch(/^[\w-]{22}$/);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await loadOrCreateConsoleKey(file)).toBe(key);
    // A file that holds something else gets a new key.
    await writeFile(file, "short\n");
    const next = await loadOrCreateConsoleKey(file);
    expect(next).not.toBe(key);
    expect((await readFile(file, "utf8")).trim()).toBe(next);
  });

  it("matches only the very same key, from the query or the cookie", () => {
    const key = "abcdefghijklmnopqrstuv";
    expect(isConsoleKey(key, key)).toBe(true);
    expect(isConsoleKey(`${key}x`, key)).toBe(false);
    expect(isConsoleKey(null, key)).toBe(false);
    expect(isConsoleKey("", key)).toBe(false);
    const request = (cookie?: string) =>
      ({ headers: cookie === undefined ? {} : { cookie } }) as IncomingMessage;
    expect(hasConsoleCookie(request(`a=1; varys-console=${key}; b=2`), key)).toBe(true);
    expect(hasConsoleCookie(request(`varys-console-old=${key}`), key)).toBe(false);
    expect(hasConsoleCookie(request("varys-console=other"), key)).toBe(false);
    expect(hasConsoleCookie(request(), key)).toBe(false);
    expect(consoleCookie(key, false)).toBe(
      `varys-console=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
    );
    expect(consoleCookie(key, true)).toMatch(/; Secure$/);
  });
});
