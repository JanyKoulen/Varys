import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AudioChunk, AudioStream, TextToSpeech } from "../../core/providers.js";

/** A program that speaks a line into a WAV file: the voice built into the computer. */
export interface SystemVoiceCommand {
  /** e.g. "macOS voice", for log lines. */
  label: string;
  program: string;
  args: (text: string, file: string) => string[];
}

/** macOS's `say`, or espeak-ng (or espeak) on Linux; none on other systems. */
export function systemVoiceCommands(platform: NodeJS.Platform = process.platform) {
  if (platform === "darwin") {
    return [
      {
        label: "macOS voice",
        program: "say",
        args: (text: string, file: string) => [
          "--file-format=WAVE",
          "--data-format=LEI16@22050",
          "-o",
          file,
          "--",
          text,
        ],
      },
    ];
  }
  if (platform === "linux") {
    return ["espeak-ng", "espeak"].map((program) => ({
      label: program,
      program,
      args: (text: string, file: string) => ["-w", file, "--", text],
    }));
  }
  return [];
}

type Run = (program: string, args: string[], signal?: AbortSignal) => Promise<void>;

const run: Run = (program, args, signal) =>
  new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 30_000, ...(signal ? { signal } : {}) }, (error) =>
      error ? reject(error) : resolve(),
    );
  });

/** The PCM16 samples of a WAV file; throws for anything else. */
export function readWav(bytes: Uint8Array): AudioChunk {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 4, bytes.byteLength)));
  if (bytes.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let sampleRate: number | undefined;
  let channels = 1;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      const format = view.getUint16(body, true);
      const bits = view.getUint16(body + 14, true);
      // 1 is plain PCM; 0xfffe wraps it in an extensible header.
      if ((format !== 1 && format !== 0xfffe) || bits !== 16) {
        throw new Error("the WAV file isn't 16-bit PCM");
      }
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
    } else if (id === "data") {
      if (sampleRate === undefined) throw new Error("the WAV file has no format");
      // Some programs writing to a pipe leave the size unset; take what is there.
      const end = Math.min(bytes.byteLength, size === 0xffffffff ? bytes.byteLength : body + size);
      const length = Math.floor((end - body) / 2);
      const samples = new Int16Array(length);
      for (let i = 0; i < length; i++) samples[i] = view.getInt16(body + i * 2, true);
      return { sampleRate, channels, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("the WAV file has no audio");
}

/**
 * Speaks with the voice built into the computer. It sounds plain, but needs no download and no
 * network, so Varys can still say that the cloud voice is unreachable.
 */
export function createSystemTextToSpeech(
  command: SystemVoiceCommand,
  deps: { run?: Run } = {},
): TextToSpeech {
  const exec = deps.run ?? run;
  return {
    async synthesize(text, _voice, signal): Promise<AudioStream> {
      const dir = await mkdtemp(join(tmpdir(), "varys-say-"));
      try {
        const file = join(dir, "line.wav");
        await exec(command.program, command.args(text, file), signal);
        const chunk = readWav(await readFile(file));
        return (async function* () {
          yield chunk;
        })();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** The first system voice that works here, or undefined; tried once with a short word. */
export async function findSystemVoice(
  deps: { platform?: NodeJS.Platform; run?: Run } = {},
): Promise<{ label: string; textToSpeech: TextToSpeech } | undefined> {
  for (const command of systemVoiceCommands(deps.platform)) {
    const textToSpeech = createSystemTextToSpeech(command, deps.run ? { run: deps.run } : {});
    try {
      for await (const _chunk of await textToSpeech.synthesize("ok")) {
        // Made a sound, so it works.
      }
      return { label: command.label, textToSpeech };
    } catch {
      // Not installed, or it can't speak; try the next one.
    }
  }
  return undefined;
}
