import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { AudioChunk } from "../../src/core/providers.js";
import { encodeWav } from "../../src/voice/audio.js";
import {
  createSystemTextToSpeech,
  findSystemVoice,
  readWav,
  systemVoiceCommands,
} from "../../src/voice/text-to-speech/system.js";

describe("readWav", () => {
  it("reads 16-bit PCM", () => {
    const chunk = readWav(encodeWav(Int16Array.from([1, -2, 300]), 22_050));
    expect(chunk).toEqual({
      sampleRate: 22_050,
      channels: 1,
      samples: Int16Array.from([1, -2, 300]),
    });
  });

  it("skips chunks before the audio", () => {
    const wav = encodeWav(Int16Array.from([7, 8]), 16_000);
    // A LIST chunk between "fmt " and "data", as some programs write.
    const extra = new Uint8Array([0x4c, 0x49, 0x53, 0x54, 2, 0, 0, 0, 0, 0]);
    const bytes = new Uint8Array(wav.byteLength + extra.byteLength);
    bytes.set(wav.subarray(0, 36), 0);
    bytes.set(extra, 36);
    bytes.set(wav.subarray(36), 36 + extra.byteLength);
    expect(readWav(bytes).samples).toEqual(Int16Array.from([7, 8]));
  });

  it("refuses anything else", () => {
    expect(() => readWav(new TextEncoder().encode("not audio at all"))).toThrow("not a WAV file");
  });
});

describe("system voice", () => {
  it("is say on a Mac and espeak on Linux", () => {
    const mac = systemVoiceCommands("darwin");
    expect(mac.map((command) => command.program)).toEqual(["say"]);
    expect(mac[0]?.args("Hi there", "/tmp/a.wav")).toEqual([
      "--file-format=WAVE",
      "--data-format=LEI16@22050",
      "-o",
      "/tmp/a.wav",
      "--",
      "Hi there",
    ]);
    expect(systemVoiceCommands("linux").map((command) => command.program)).toEqual([
      "espeak-ng",
      "espeak",
    ]);
    expect(systemVoiceCommands("win32")).toEqual([]);
  });

  it("speaks the line the program wrote", async () => {
    const runs: string[][] = [];
    const tts = createSystemTextToSpeech(systemVoiceCommands("darwin")[0] ?? fail(), {
      run: async (program, args) => {
        runs.push([program, ...args]);
        await writeFile(args[3] ?? "", encodeWav(Int16Array.from([5, 6, 7]), 22_050));
      },
    });
    const chunks: AudioChunk[] = [];
    for await (const chunk of await tts.synthesize("I can't reach OpenAI.")) chunks.push(chunk);
    expect(chunks).toEqual([
      { sampleRate: 22_050, channels: 1, samples: Int16Array.from([5, 6, 7]) },
    ]);
    expect(runs[0]?.at(-1)).toBe("I can't reach OpenAI.");
  });

  it("says why its program failed, and stops it when the line is called off", async () => {
    const voice = (script: string) =>
      createSystemTextToSpeech({
        label: "test voice",
        program: process.execPath,
        args: (_text, file) => ["-e", script, file],
      });
    await expect(
      voice("console.error('no voices installed'); process.exit(1)").synthesize("Hi"),
    ).rejects.toThrow("no voices installed");
    const stop = new AbortController();
    const speaking = voice("setTimeout(() => {}, 10_000)").synthesize("Hi", undefined, stop.signal);
    stop.abort();
    await expect(speaking).rejects.toMatchObject({ name: "AbortError" });
  });

  it("finds the first program that works", async () => {
    const tried: string[] = [];
    const found = await findSystemVoice({
      platform: "linux",
      run: async (program, args) => {
        tried.push(program);
        if (program === "espeak-ng") throw new Error("not found");
        await writeFile(args[1] ?? "", encodeWav(Int16Array.from([1]), 22_050));
      },
    });
    expect(tried).toEqual(["espeak-ng", "espeak"]);
    expect(found?.label).toBe("espeak");
    expect(await findSystemVoice({ platform: "win32" })).toBeUndefined();
  });
});

function fail(): never {
  throw new Error("no command");
}
