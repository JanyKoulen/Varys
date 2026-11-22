import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { windowsBackend } from "../../src/sensors/windows-audio.js";
import { fakeSystem } from "./fake-audio-process.js";

describe("Windows", () => {
  it("lists the microphones and speakers its helper finds, and starts it on a picked one", async () => {
    // The helper already built, as the first start leaves it.
    const binDir = await mkdtemp(join(tmpdir(), "varys-bin-"));
    const source = await readFile(new URL("../../native/windows-audio.cs", import.meta.url));
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
    const helper = join(binDir, `varys-audio-${hash}.exe`);
    await writeFile(helper, "");
    try {
      const system = fakeSystem({
        [`${helper} --list`]:
          'devices [{"uid":"USB Speakerphone","name":"USB Speakerphone","input":true,"output":false},{"uid":"Speakers (Realtek)","name":"Speakers (Realtek)","input":false,"output":true}]\r\n',
      });
      const backend = await windowsBackend({ microphone: "USB" }, binDir, () => {}, system.deps);
      if ("reason" in backend) throw new Error(backend.reason);
      expect(await backend.devices?.()).toEqual([
        { uid: "USB Speakerphone", name: "USB Speakerphone", input: true, output: false },
        { uid: "Speakers (Realtek)", name: "Speakers (Realtek)", input: false, output: true },
      ]);
      await backend.reroute?.({ speaker: "Speakers (Realtek)" });
      backend.start();
      expect(system.spawned[0]?.args).toEqual([
        "--microphone",
        "USB",
        "--speaker",
        "Speakers (Realtek)",
      ]);
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });
});
