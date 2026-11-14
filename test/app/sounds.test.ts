import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startSounds } from "../../src/app/sounds.js";

let modelsDir: string;

beforeEach(async () => {
  modelsDir = await mkdtemp(join(tmpdir(), "varys-sounds-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(modelsDir, { recursive: true, force: true });
});

it("says what went wrong and what tries again when the sound detector can't download", async () => {
  // Offline: the name of the download's server doesn't resolve.
  const offline = Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), {
    code: "ENOTFOUND",
  });
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("fetch failed", { cause: offline });
  });
  const warned: string[] = [];
  await startSounds({
    modelsDir,
    bus: { publish: () => {} },
    microphones: { onAudio: () => () => {} },
    speaking: { isSpeaking: () => false },
    print: () => {},
    warn: (line) => warned.push(line),
    app: () => undefined,
  });
  await vi.waitFor(() => expect(warned).toHaveLength(1));
  // Setup leaves this model to Varys, so the next start is what tries again.
  expect(warned[0]).toBe(
    "Sound events are off: couldn't find github.com: is this computer online? (the next `varys start` tries again)",
  );
});
