import { describe, expect, it, vi } from "vitest";
import { RequestTimeout } from "../../src/core/http.js";
import { errorMessage } from "../../src/core/unknown.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { VoiceConfigError } from "../../src/voice/config-values.js";
import { OpenAIRequestError } from "../../src/voice/openai-http.js";
import { createTextToSpeech } from "../../src/voice/text-to-speech/index.js";
import { collect, fakeFetch, headerOf, silentFetch, streamResponse } from "./helpers.js";

const fakeKey = "test-key-not-real";
const modelsDir = "/home/user/.varys/models";

function openaiConfig(textToSpeech: Record<string, unknown> = {}) {
  return parseVoiceConfig(
    { openai: { apiKey: fakeKey }, voice: { textToSpeech } },
    { env: {}, modelsDir },
  );
}

describe("OpenAI text-to-speech", () => {
  it("requests raw PCM with the configured model, voice and instructions", async () => {
    const fetch = fakeFetch(streamResponse([new Uint8Array([0x10, 0x00])]));
    const tts = createTextToSpeech(
      openaiConfig({ openai: { voice: "cedar", instructions: "Speak warmly." } }),
      { fetch },
    );

    await collect(await tts.synthesize("Welcome back, Alex."));

    const [request] = fetch.requests;
    expect(request?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(request?.init.method).toBe("POST");
    expect(headerOf(request?.init ?? {}, "authorization")).toBe(`Bearer ${fakeKey}`);
    expect(JSON.parse(String(request?.init.body))).toEqual({
      model: "gpt-4o-mini-tts",
      voice: "cedar",
      input: "Welcome back, Alex.",
      response_format: "pcm",
      instructions: "Speak warmly.",
    });
  });

  it("lets a call override the voice", async () => {
    const fetch = fakeFetch(streamResponse([]));
    const tts = createTextToSpeech(openaiConfig(), { fetch });
    await collect(await tts.synthesize("Hi", "ash"));
    expect(JSON.parse(String(fetch.requests[0]?.init.body)).voice).toBe("ash");
  });

  it("streams 24 kHz PCM16 even when bytes split a sample", async () => {
    const fetch = fakeFetch(
      streamResponse([new Uint8Array([0x01, 0x00, 0xff]), new Uint8Array([0xff, 0x00, 0x80])]),
    );
    const tts = createTextToSpeech(openaiConfig(), { fetch });

    const chunks = await collect(await tts.synthesize("Hi"));

    expect(chunks.flatMap((chunk) => Array.from(chunk.samples))).toEqual([1, -1, -32768]);
    expect(chunks.every((chunk) => chunk.sampleRate === 24_000)).toBe(true);
  });

  it("fails a sentence whose audio stops partway, but not one that stays open after the end", async () => {
    vi.useFakeTimers();
    try {
      const hanging = (bytes: number) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(bytes));
            },
          }),
        );
      // 0.1 s of audio for a sentence that needs a few seconds: the download stalled.
      const cut = await createTextToSpeech(openaiConfig(), {
        fetch: fakeFetch(hanging(4800)),
      }).synthesize("You've got two unread emails, a receipt and a message from Boardy.");
      const failed = collect(cut).then(
        () => "done",
        (error: Error) => error.name,
      );
      await vi.advanceTimersByTimeAsync(3000);
      expect(await failed).toBe("SpeechStalled");

      // 2 s of audio for "Welcome back.": all there, the connection just stayed open.
      const whole = await createTextToSpeech(openaiConfig(), {
        fetch: fakeFetch(hanging(96_000)),
      }).synthesize("Welcome back.");
      const ended = collect(whole).then(() => "done");
      await vi.advanceTimersByTimeAsync(3000);
      expect(await ended).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a voice that never starts answering, so a backup can say the sentence", async () => {
    vi.useFakeTimers();
    try {
      const tts = createTextToSpeech(openaiConfig(), { fetch: silentFetch() });
      const said = tts.synthesize("Hi").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await said;
      expect(error).toBeInstanceOf(RequestTimeout);
      expect(errorMessage(error)).toBe("OpenAI's voice did not answer within 10 s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a voice that answers but never sends audio, as on one that never answers", async () => {
    vi.useFakeTimers();
    try {
      const silent = new Response(new ReadableStream<Uint8Array>({ start() {} }));
      const tts = createTextToSpeech(openaiConfig(), { fetch: fakeFetch(silent) });
      const failed = collect(await tts.synthesize("Hi")).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await failed;
      expect(error).toBeInstanceOf(RequestTimeout);
      expect(errorMessage(error)).toBe("OpenAI sent no audio within 10 s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a sentence that started in time stream for longer than the time limit", async () => {
    vi.useFakeTimers();
    try {
      let send = (_bytes: Uint8Array) => {};
      let close = () => {};
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          send = (bytes) => controller.enqueue(bytes);
          close = () => controller.close();
        },
      });
      const tts = createTextToSpeech(openaiConfig(), { fetch: fakeFetch(new Response(body)) });
      const audio = collect(await tts.synthesize("A long answer, read out bit by bit."));
      // Two seconds of audio every two seconds, for twenty seconds.
      for (let second = 0; second < 20; second += 2) {
        send(new Uint8Array(96_000));
        await vi.advanceTimersByTimeAsync(2000);
      }
      close();
      expect((await audio).reduce((sum, chunk) => sum + chunk.samples.length, 0)).toBe(480_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects with the API's message and never includes the key", async () => {
    const fetch = fakeFetch(
      new Response(
        JSON.stringify({
          error: {
            message: "Incorrect API key provided: sk-proj-abc*****wxyz.",
            code: "invalid_api_key",
          },
        }),
        { status: 401 },
      ),
    );
    const tts = createTextToSpeech(openaiConfig(), { fetch });

    const error = await tts.synthesize("Hi").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OpenAIRequestError);
    expect(error).toMatchObject({ status: 401, code: "invalid_api_key" });
    const message = errorMessage(error);
    expect(message).toContain("Incorrect API key provided");
    expect(message).not.toContain("sk-proj");
    expect(message).not.toContain(fakeKey);
  });

  it("explains how to fix a missing key", () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    expect(() => createTextToSpeech(config)).toThrow(VoiceConfigError);
    expect(() => createTextToSpeech(config)).toThrow(/OPENAI_API_KEY.*kokoro/);
  });
});
