import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ComputerAudioSettings } from "../../src/sensors/audio-backend.js";
import { windowsBackend } from "../../src/sensors/windows-audio.js";
import { fakeSystem } from "./fake-audio-process.js";

describe("Windows", () => {
  let binDir: string;

  beforeEach(async () => {
    // The helper already built, as the first start leaves it.
    binDir = await mkdtemp(join(tmpdir(), "varys-bin-"));
    const source = await readFile(new URL("../../native/windows-audio.cs", import.meta.url));
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
    await writeFile(join(binDir, `varys-audio-${hash}.exe`), "");
  });

  afterEach(async () => {
    await rm(binDir, { recursive: true, force: true });
  });

  async function backend(settings: ComputerAudioSettings = {}) {
    const system = fakeSystem({});
    const logged: string[] = [];
    const made = await windowsBackend(settings, binDir, (line) => logged.push(line), system.deps);
    if ("reason" in made) throw new Error(made.reason);
    return { backend: made, system, logged };
  }

  it("starts its helper on the devices config.json names, without echo cancelling", async () => {
    const { backend: audio, system } = await backend({
      microphone: "USB",
      speaker: "Speakers (Realtek)",
    });
    audio.start();
    expect(system.spawned[0]?.args).toEqual([
      "--microphone",
      "USB",
      "--speaker",
      "Speakers (Realtek)",
    ]);
    expect(audio.echoCancelling).toBe(false);
  });

  it("cancels echo on Windows' default devices, so the user can talk over Varys", async () => {
    const { backend: audio, system } = await backend();
    expect(audio.label).toBe("Windows audio with Windows' echo cancelling");
    audio.start();
    expect(system.spawned[0]?.args).toEqual(["--echo-cancelling"]);
    system.spawned[0]?.stderr.write("ready with echo cancelling\n");
    await sleep(5);
    expect(audio.echoCancelling).toBe(true);
  });

  it("goes on without echo cancelling when the canceller doesn't start", async () => {
    const { backend: audio, system, logged } = await backend();
    audio.start();
    system.spawned[0]?.stderr.write("echo cancelling is off: Class not registered\nready\n");
    await sleep(5);
    expect(audio.echoCancelling).toBe(false);
    expect(logged).toEqual([
      'Computer audio goes on without echo cancelling, so Varys doesn\'t listen while it talks; with headphones, "computerAudio": { "noEcho": true } lets you talk over it',
    ]);
    audio.start();
    expect(system.spawned[1]?.args).toEqual([]);
  });

  it("starts again without echo cancelling once the canceller stops or fails starting", async () => {
    for (const code of [3, -1073741819]) {
      const { backend: audio, system } = await backend();
      audio.start();
      if (code === 3) system.spawned[0]?.stderr.write("ready with echo cancelling\n");
      await sleep(5);
      system.spawned[0]?.exit(code);
      expect(audio.echoCancelling).toBe(false);
      audio.start();
      expect(system.spawned[1]?.args).toEqual([]);
    }
  });

  it("keeps trying echo cancelling when the helper was only stopped or found no device", async () => {
    for (const code of [null, 0, 2]) {
      const { backend: audio, system } = await backend();
      audio.start();
      system.spawned[0]?.exit(code);
      audio.start();
      expect(system.spawned[1]?.args).toEqual(["--echo-cancelling"]);
    }
  });

  it("needs no echo cancelling with headphones", async () => {
    const { backend: audio, system } = await backend({ noEcho: true });
    audio.start();
    expect(system.spawned[0]?.args).toEqual([]);
    expect(audio.echoCancelling).toBe(true);
  });
});
