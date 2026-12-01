import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { start } from "../../src/app/start.js";
import { varysPaths } from "../../src/core/paths.js";

// The wake word and the answer capture need models this computer doesn't have; with stand-ins,
// Varys can talk, so it starts Claude for today's conversation as it comes up.
vi.mock("../../src/voice/wake-word.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/voice/wake-word.js")>();
  return {
    ...original,
    createWakeWord: async () =>
      original.createWakeWordWithEngine({
        createStream: () => ({ accept: () => ({ wake: false }) }),
      }),
  };
});
vi.mock("../../src/voice/answer-capture.js", () => ({
  createAnswerCapture: async () => ({ listen: async () => "" }),
}));
// The made-up key would go to OpenAI, which turns it away when this computer is online, and
// Varys then has no conversation to start Claude for.
vi.mock("../../src/setup/key-check.js", () => ({
  checkOpenAIKey: async () => ({ ok: true }),
}));

/** Whether a process is still running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * `varys start` with a voice: an OpenAI key, and a stand-in `claude` that records its process id
 * and runs until its input ends, as Claude Code does in a conversation.
 */
describe.skipIf(process.platform === "win32")("varys start with a voice", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let pids: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "varys-start-voice-"));
    const bin = join(home, "bin");
    pids = join(home, "claude-pids");
    await mkdir(bin);
    await writeFile(
      join(bin, "claude"),
      [
        "#!/bin/sh",
        `if [ "$1" = "auth" ]; then echo '{"loggedIn":true}'; exit 0; fi`,
        `echo $$ >> '${pids}'`,
        "exec cat > /dev/null",
        "",
      ].join("\n"),
    );
    await chmod(join(bin, "claude"), 0o755);
    env = {
      VARYS_HOME: join(home, ".varys"),
      HOME: home,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      OPENAI_API_KEY: "sk-test-not-a-real-key-0123456789",
    };
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", env.PATH as string);
    await mkdir(join(home, ".varys"), { recursive: true });
    await writeFile(
      join(home, ".varys", "config.json"),
      `${JSON.stringify({
        sounds: { enabled: false },
        conversation: { attention: false },
        // Not the Mac's own speakers and microphone, whatever computer runs the tests.
        macAudio: false,
        findSpeakers: false,
        findCameras: false,
      })}\n`,
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it("stops the Claude it started for today's conversation when Varys stops", async () => {
    let stop = () => {};
    const lines: string[] = [];
    const running = start(
      { port: 0, verbose: false },
      {
        paths: varysPaths(env),
        env,
        output: { out: (line) => lines.push(line), err: (line) => lines.push(line) },
        version: async () => undefined,
        models: async () => [],
        stop: new Promise<void>((resolve) => {
          stop = resolve;
        }),
      },
    );
    await vi.waitFor(() => expect(lines).toContain("Varys is running."), { timeout: 10_000 });
    const started = await vi.waitFor(
      async () => {
        const text = await readFile(pids, "utf8");
        expect(text).toMatch(/\d/);
        return text.trim().split("\n").map(Number);
      },
      { timeout: 5000 },
    );
    stop();
    expect(await running).toBe(0);
    const left = started.filter(alive);
    for (const pid of left) process.kill(pid, "SIGKILL");
    expect(left).toEqual([]);
  }, 30_000);
});
