import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consoleProtocols, keyInProtocols } from "../../src/console/protocol.js";
import {
  carriesConsoleKey,
  isConsoleKey,
  loadOrCreateConsoleKey,
  oldCookieRemoval,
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

  it("matches only the very same key, carried among a socket's protocols", () => {
    const key = "abcdefghijklmnopqrstuv";
    expect(isConsoleKey(key, key)).toBe(true);
    expect(isConsoleKey(`${key}x`, key)).toBe(false);
    expect(isConsoleKey(null, key)).toBe(false);
    expect(isConsoleKey("", key)).toBe(false);
    const request = (headers: IncomingMessage["headers"]) => ({ headers }) as IncomingMessage;
    const header = consoleProtocols(key).join(", ");
    expect(header).toBe(`varys, varys-key.${key}`);
    expect(keyInProtocols(header)).toBe(key);
    expect(carriesConsoleKey(request({ "sec-websocket-protocol": header }), key)).toBe(true);
    expect(carriesConsoleKey(request({ "sec-websocket-protocol": "varys" }), key)).toBe(false);
    expect(
      carriesConsoleKey(request({ "sec-websocket-protocol": "varys, varys-key.other" }), key),
    ).toBe(false);
    expect(carriesConsoleKey(request({ cookie: `varys-console=${key}` }), key)).toBe(false);
    expect(oldCookieRemoval(request({ cookie: `a=1; varys-console=${key}` }))).toMatch(
      /^varys-console=; Path=\/; Max-Age=0;/,
    );
    expect(oldCookieRemoval(request({ cookie: "varys-console-old=1" }))).toBeUndefined();
    expect(oldCookieRemoval(request({}))).toBeUndefined();
  });
});
