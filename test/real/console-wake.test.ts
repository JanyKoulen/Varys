import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it } from "vitest";
import WebSocket from "ws";
import { createDownsampler } from "../../src/sensors/pcm.js";
import { pcm16ToFloat } from "../../src/voice/audio.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { settingsOf } from "../../src/voice/provider.js";
import {
  createKokoroTextToSpeech,
  kokoroTextToSpeech,
} from "../../src/voice/text-to-speech/kokoro.js";
import { createWakeWord } from "../../src/voice/wake-word.js";
import { realModels } from "./models.js";

// The whole way from a microphone to the wake word: the built `varys start`, its console page in
// a real Chrome given Kokoro saying "Hey Varys" as its microphone. Needs `npm run build` first,
// which `npm run test:real` does.

const models = inject("modelsDir");
const heard = /heard Hey Varys on this computer, listening…/i;
const chrome = [
  process.env.VARYS_TEST_CHROME,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path !== undefined && path !== "" && existsSync(path));

describe.skipIf(chrome === undefined)("console microphone reaches the wake word", () => {
  const children: ChildProcess[] = [];

  afterAll(() => {
    for (const child of children) child.kill("SIGKILL");
  });

  it("hears Kokoro say Hey Varys through the This computer page", async () => {
    const home = await mkdtemp(join(tmpdir(), "varys-e2e-"));
    const modelDir = join(home, "models");
    await mkdir(modelDir, { recursive: true });
    for (const spec of realModels) {
      await symlink(join(models, spec.target), join(modelDir, spec.target));
    }
    await writeFile(
      join(home, "config.json"),
      `${JSON.stringify({
        voice: {
          textToSpeech: { provider: "kokoro" },
          speechToText: { provider: "parakeet" },
        },
      })}\n`,
    );

    const phrase = await spokenPhrase(modelDir);
    const wav = join(home, "hey-varys.wav");
    await writeFile(wav, stereoWav(upsample(phrase, 3), 48_000));

    const port = await freePort();
    const output: string[] = [];
    const child = spawn(
      process.execPath,
      [join("dist", "cli", "main.js"), "start", "--port", String(port), "--verbose"],
      {
        env: { ...process.env, VARYS_HOME: home, OPENAI_API_KEY: "" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(child);
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    await waitFor(
      () => output.join("").includes("Varys is running."),
      60_000,
      () => output.join(""),
    );

    // The console's address carries the key that lets the page in.
    const consoleUrl = /Console:\s+(\S+)/.exec(output.join(""))?.[1];
    if (consoleUrl === undefined) throw new Error(`no console address\n${output.join("")}`);
    const page = await openConsole(consoleUrl, wav, children);
    try {
      await page.click("computer-start");
      await page.waitFor(
        (state) => state.indicator.includes("listening"),
        "the page did not start the microphone",
      );
      await waitFor(
        () => heard.test(output.join("")),
        30_000,
        () => `${page.lastState()}\n${output.join("")}`,
      );
    } finally {
      page.close();
    }
    expect(output.join("")).toMatch(heard);
  }, 180_000);
});

/** A 16 kHz clip the installed wake word already accepts, so a miss later is the audio path. */
async function spokenPhrase(modelsDir: string): Promise<Int16Array> {
  const config = parseVoiceConfig({}, { env: {}, modelsDir });
  const wakeWord = await createWakeWord(config);
  const voices = ["bf_emma", "bm_george", "af_heart", "am_michael"];
  for (const voice of voices) {
    const tts = createKokoroTextToSpeech({
      ...settingsOf(config.settings.textToSpeech, kokoroTextToSpeech),
      voice,
      modelsDir,
    });
    const parts: Int16Array[] = [];
    let sampleRate = 24_000;
    for await (const chunk of await tts.synthesize("Hey Varys.")) {
      parts.push(chunk.samples);
      sampleRate = chunk.sampleRate;
    }
    const clip = downsample(concat(parts), sampleRate);
    const heard = await wakes(wakeWord, clip);
    if (heard) {
      const silence = new Int16Array(16_000);
      return concat([silence, clip, silence, clip, silence]);
    }
  }
  throw new Error("The wake word did not hear any Kokoro voice say Hey Varys");
}

async function wakes(
  wakeWord: Awaited<ReturnType<typeof createWakeWord>>,
  clip: Int16Array,
): Promise<boolean> {
  let heard = false;
  const stop = wakeWord.onWake(() => {
    heard = true;
  });
  const chunk = 1600;
  for (let i = 0; i < clip.length; i += chunk) {
    wakeWord.accept("clip", clip.subarray(i, i + chunk));
  }
  const silence = new Int16Array(16_000);
  for (let i = 0; i < silence.length; i += chunk)
    wakeWord.accept("clip", silence.subarray(i, i + chunk));
  wakeWord.forget("clip");
  stop();
  return heard;
}

function downsample(samples: Int16Array, sampleRate: number): Int16Array {
  return createDownsampler(sampleRate, 16_000)(pcm16ToFloat(samples));
}

function upsample(samples: Int16Array, factor: number): Int16Array {
  const out = new Int16Array(samples.length * factor);
  for (let i = 0; i < samples.length; i++) {
    out.fill(samples[i] ?? 0, i * factor, (i + 1) * factor);
  }
  return out;
}

function concat(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function stereoWav(mono: Int16Array, sampleRate: number): Buffer {
  const dataBytes = mono.length * 2 * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write("WAVE", 8);
  bytes.write("fmt ", 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < mono.length; i++) {
    bytes.writeInt16LE(mono[i] ?? 0, 44 + i * 4);
    bytes.writeInt16LE(mono[i] ?? 0, 44 + i * 4 + 2);
  }
  return bytes;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(
  ready: () => boolean,
  timeoutMs: number,
  detail: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out\n${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

interface PageState {
  status: string;
  indicator: string;
  message: string;
}

async function openConsole(url: string, wav: string, children: ChildProcess[]) {
  if (chrome === undefined) throw new Error("No Chrome found: set VARYS_TEST_CHROME");
  const userData = await mkdtemp(join(tmpdir(), "varys-chrome-"));
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      "--autoplay-policy=no-user-gesture-required",
      "--ignore-certificate-errors",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${userData}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(browser);
  const browserUrl = await new Promise<string>((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error(`Chrome did not start\n${text}`)), 15_000);
    browser.stderr?.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(text);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browser.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited ${code}\n${text}`));
    });
  });

  const cdp = await connectCdp(browserUrl);
  const created = (await cdp.send("Target.createTarget", { url: "about:blank" })) as {
    targetId: string;
  };
  const attached = (await cdp.send("Target.attachToTarget", {
    targetId: created.targetId,
    flatten: true,
  })) as { sessionId: string };
  const sessionId = attached.sessionId;
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Page.navigate", { url }, sessionId);

  let last = { status: "", indicator: "", message: "" };
  const read = async (): Promise<PageState> => {
    const result = (await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(() => ({
          status: document.getElementById("status")?.textContent ?? "",
          indicator: document.getElementById("computer-indicator")?.textContent ?? "",
          message: document.getElementById("computer-message")?.textContent ?? "",
        }))()`,
        returnByValue: true,
      },
      sessionId,
    )) as { result?: { value?: PageState } };
    last = result.result?.value ?? last;
    return last;
  };

  const poll = async (predicate: (state: PageState) => boolean, error: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (predicate(await read())) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`${error}\n${JSON.stringify(last)}`);
  };

  return {
    lastState: () => JSON.stringify(last),
    waitFor: poll,
    async click(id: string) {
      await poll((state) => state.status.includes("Connected"), "console did not connect");
      const result = (await cdp.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const button = document.getElementById(${JSON.stringify(id)});
            const rect = button.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          })()`,
          returnByValue: true,
        },
        sessionId,
      )) as { result?: { value?: { x: number; y: number } } };
      const point = result.result?.value;
      if (point === undefined) throw new Error("could not find the start button");
      for (const type of ["mousePressed", "mouseReleased"] as const) {
        await cdp.send(
          "Input.dispatchMouseEvent",
          { type, x: point.x, y: point.y, button: "left", clickCount: 1 },
          sessionId,
        );
      }
    },
    close() {
      cdp.close();
      browser.kill("SIGKILL");
    },
  };
}

interface Cdp {
  send(method: string, params?: object, sessionId?: string): Promise<unknown>;
  close(): void;
}

function connectCdp(url: string): Promise<Cdp> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { maxPayload: 8 * 1024 * 1024 });
    let next = 0;
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (message.id === undefined) return;
      const waiter = pending.get(message.id);
      if (waiter === undefined) return;
      pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    ws.once("open", () => {
      resolve({
        send(method, params = {}, sessionId) {
          const id = ++next;
          ws.send(
            JSON.stringify({
              id,
              method,
              params,
              ...(sessionId === undefined ? {} : { sessionId }),
            }),
          );
          return new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
        },
        close() {
          ws.close();
        },
      });
    });
    ws.once("error", reject);
  });
}
