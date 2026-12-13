import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startNearbyWords } from "../../src/app/nearby.js";
import { nearbySpeechModel } from "../../src/voice/model-catalog.js";
import type { NearbyWords } from "../../src/voice/nearby-words.js";

let modelsDir: string;

beforeEach(async () => {
  modelsDir = await mkdtemp(join(tmpdir(), "varys-nearby-"));
});
afterEach(async () => {
  await rm(modelsDir, { recursive: true, force: true });
});

function fakeWords(heard: string) {
  const warmed = vi.fn(async () => {});
  const words: NearbyWords = { hear: async () => heard, warm: warmed };
  return { words, warmed };
}

it("loads an installed model at start, so the first speech heard doesn't wait for it", async () => {
  const dir = join(modelsDir, nearbySpeechModel.target);
  await mkdir(dir, { recursive: true });
  for (const [name, size] of Object.entries(nearbySpeechModel.files ?? {})) {
    // Each file its own size, without writing it all out.
    await writeFile(join(dir, name), "");
    await truncate(join(dir, name), size);
  }
  const { words, warmed } = fakeWords("hello");
  const fetch = vi.fn();
  const nearby = await startNearbyWords({
    modelsDir,
    words,
    fetch,
    print: () => {},
    log: () => {},
  });
  expect(warmed).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(await nearby.hear(new Int16Array(160))).toBe("hello");
});

it("hears nothing while it downloads, and says so when the download fails", async () => {
  const offline = Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), {
    code: "ENOTFOUND",
  });
  let fail: ((error: unknown) => void) | undefined;
  const printed: string[] = [];
  const logged: string[] = [];
  const { words } = fakeWords("hello");
  const nearby = await startNearbyWords({
    modelsDir,
    words,
    fetch: () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    print: (line) => printed.push(line),
    log: (line) => logged.push(line),
  });
  expect(printed).toEqual(["  Downloading the nearby speech check (108 MB) in the background…"]);
  await expect(nearby.hear(new Int16Array(160))).rejects.toThrow(
    "the nearby speech check is still downloading",
  );
  await vi.waitFor(() => expect(fail).toBeDefined());
  fail?.(offline);
  await vi.waitFor(() => expect(logged).toHaveLength(1));
  expect(logged[0]).toBe(
    `Varys hears only "Hey Varys" for now: the nearby speech check couldn't download: couldn't find github.com: is this computer online? (the next \`varys start\` tries again)`,
  );
});
