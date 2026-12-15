import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScreen } from "../../src/sensors/screen.js";
import { buildWindowsHelper } from "../../src/sensors/windows-helper.js";
import { createWindowsHands, windowsScreenHelper } from "../../src/sensors/windows-screen.js";

// The C# helpers built and run for real, with the compiler that comes with Windows: only on
// Windows, which CI runs the whole suite on too.

describe.runIf(process.platform === "win32")("the Windows helpers on Windows", () => {
  let binDir = "";
  beforeAll(async () => {
    binDir = await mkdtemp(join(tmpdir(), "varys-bin-"));
  });
  afterAll(async () => {
    // A helper that was just told to stop can hold its file for a moment longer.
    await rm(binDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("build with the C# compiler that comes with Windows", { timeout: 180_000 }, async () => {
    const audio = await buildWindowsHelper(
      { file: "windows-audio.cs", name: "varys-audio", what: "the Windows audio helper" },
      binDir,
      () => {},
    );
    expect(audio).toMatchObject({ ok: true });
    expect(await buildWindowsHelper(windowsScreenHelper, binDir, () => {})).toMatchObject({
      ok: true,
    });
  });

  it("answer what the screen shows", { timeout: 60_000 }, async () => {
    const screen = createScreen(undefined, "win32", { binDir });
    expect(await screen.idleMs()).toEqual(expect.any(Number));
    // This test runs outside every app window, or in the one in front: either answer will do.
    expect([true, false, undefined]).toContain(await screen.inFront(process.pid));
    const focus = await screen.focus();
    expect(focus?.clipboardChanges).toEqual(expect.any(Number));
  });

  it("act as hands, answering each request", { timeout: 60_000 }, async () => {
    const hands = createWindowsHands({ binDir });
    try {
      expect(await hands.front()).toEqual(expect.any(Object));
      await expect(hands.press?.(1)).rejects.toThrow("No such element.");
    } finally {
      await hands.close();
    }
  });
});
