import { describe, expect, it, vi } from "vitest";
import { RequestTimeout } from "../../src/core/http.js";
import { errorMessage } from "../../src/core/unknown.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { VoiceConfigError } from "../../src/voice/config-values.js";
import { ElevenLabsRequestError } from "../../src/voice/text-to-speech/elevenlabs.js";
import { createTextToSpeech } from "../../src/voice/text-to-speech/index.js";
import { collect, fakeFetch, headerOf, silentFetch, streamResponse } from "./helpers.js";

const fakeKey = "test-elevenlabs-key-not-real";
const modelsDir = "/home/user/.varys/models";

function elevenlabsConfig(elevenlabs: Record<string, unknown> = {}, env = {}) {
  return parseVoiceConfig(
    {
      elevenlabs: { apiKey: fakeKey },
      voice: { textToSpeech: { provider: "elevenlabs", elevenlabs } },
    },
    { env, modelsDir },
  );
}

describe("ElevenLabs text-to-speech", () => {
  it("streams 24 kHz PCM from the voice's stream endpoint with the fast model", async () => {
    const fetch = fakeFetch(streamResponse([new Uint8Array([0x01, 0x00, 0xff, 0xff])]));
    const tts = createTextToSpeech(elevenlabsConfig({ voice: "voice-123" }), { fetch });

    const chunks = await collect(await tts.synthesize("Welcome back."));

    const [request] = fetch.requests;
    expect(request?.url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/voice-123/stream?output_format=pcm_24000",
    );
    expect(request?.init.method).toBe("POST");
    expect(headerOf(request?.init ?? {}, "xi-api-key")).toBe(fakeKey);
    expect(JSON.parse(String(request?.init.body))).toEqual({
      text: "Welcome back.",
      model_id: "eleven_flash_v2_5",
    });
    expect(chunks.flatMap((chunk) => Array.from(chunk.samples))).toEqual([1, -1]);
    expect(chunks.every((chunk) => chunk.sampleRate === 24_000)).toBe(true);
  });

  it("uses the model, speed and voice set, and a voice a call asks for", async () => {
    const fetch = fakeFetch(streamResponse([]), streamResponse([]));
    const tts = createTextToSpeech(
      elevenlabsConfig({ voice: "voice-123", model: "eleven_turbo_v2_5", speed: 1.1 }),
      { fetch },
    );
    await collect(await tts.synthesize("Hi"));
    await collect(await tts.synthesize("Hi", "other/voice"));
    expect(JSON.parse(String(fetch.requests[0]?.init.body))).toEqual({
      text: "Hi",
      model_id: "eleven_turbo_v2_5",
      voice_settings: { speed: 1.1 },
    });
    expect(fetch.requests[1]?.url).toContain("/text-to-speech/other%2Fvoice/stream");
  });

  it("speaks the user's language, unless the model can't be told one", async () => {
    const fetch = fakeFetch(streamResponse([]), streamResponse([]), streamResponse([]));
    const config = (elevenlabs: Record<string, unknown>) =>
      parseVoiceConfig(
        {
          elevenlabs: { apiKey: fakeKey },
          voice: { language: "pt-BR", textToSpeech: { provider: "elevenlabs", elevenlabs } },
        },
        { env: {}, modelsDir },
      );
    for (const elevenlabs of [{}, { language: "es" }, { model: "eleven_multilingual_v2" }]) {
      await collect(await createTextToSpeech(config(elevenlabs), { fetch }).synthesize("Olá"));
    }
    const sent = fetch.requests.map((request) => JSON.parse(String(request.init.body)));
    expect(sent.map((body) => body.language_code)).toEqual(["pt", "es", undefined]);
  });

  it("has a voice by default and checks the speed's range", () => {
    expect(elevenlabsConfig().settings.textToSpeech.providers.elevenlabs).toEqual({
      voice: "OZ0L6eISlOejga3XjDFt",
      model: "eleven_flash_v2_5",
    });
    expect(() => elevenlabsConfig({ speed: 2 })).toThrow(
      "voice.textToSpeech.elevenlabs.speed must be between 0.7 and 1.2",
    );
  });

  it("takes the key from ELEVENLABS_API_KEY", async () => {
    const config = parseVoiceConfig(
      { voice: { textToSpeech: { provider: "elevenlabs" } } },
      { env: { ELEVENLABS_API_KEY: fakeKey }, modelsDir },
    );
    const fetch = fakeFetch(streamResponse([]));
    await collect(await createTextToSpeech(config, { fetch }).synthesize("Hi"));
    expect(headerOf(fetch.requests[0]?.init ?? {}, "xi-api-key")).toBe(fakeKey);
  });

  it("says where the key goes when there is none", () => {
    const config = parseVoiceConfig(
      { voice: { textToSpeech: { provider: "elevenlabs" } } },
      { env: { OPENAI_API_KEY: "openai-key-not-real" }, modelsDir },
    );
    expect(() => createTextToSpeech(config)).toThrow(VoiceConfigError);
    expect(() => createTextToSpeech(config)).toThrow(
      'ElevenLabs text-to-speech needs an API key. Set "elevenlabs.apiKey" in ' +
        "~/.varys/config.json or the ELEVENLABS_API_KEY environment variable, or set " +
        '"voice.textToSpeech.provider" to "kokoro".',
    );
  });

  it("says which setting to change when the voice isn't one of the user's", async () => {
    const fetch = fakeFetch(
      new Response(
        JSON.stringify({
          detail: { status: "voice_not_found", message: "A voice with that ID was not found." },
        }),
        { status: 404 },
      ),
    );
    const error = await createTextToSpeech(elevenlabsConfig({ voice: "gone" }), { fetch })
      .synthesize("Hi")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ElevenLabsRequestError);
    expect(error).toMatchObject({ status: 404 });
    expect(errorMessage(error)).toBe(
      "ElevenLabs request failed: A voice with that ID was not found. Set " +
        '"voice.textToSpeech.elevenlabs.voice" to the ID of one of your ElevenLabs voices (not "gone").',
    );
  });

  it("passes on ElevenLabs' own message, never the key", async () => {
    const fetch = fakeFetch(
      new Response(
        JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid API key" } }),
        { status: 401 },
      ),
      new Response(JSON.stringify({ detail: [{ loc: ["body", "text"], msg: "Field required" }] }), {
        status: 422,
      }),
      new Response("upstream down", { status: 503, statusText: "Service Unavailable" }),
    );
    const tts = createTextToSpeech(elevenlabsConfig(), { fetch });
    const messages: string[] = [];
    for (let i = 0; i < 3; i++) {
      messages.push(
        await tts.synthesize("Hi").then(
          () => "no error",
          (error: Error) => error.message,
        ),
      );
    }
    expect(messages).toEqual([
      "ElevenLabs request failed: Invalid API key.",
      "ElevenLabs request failed: Field required.",
      "ElevenLabs request failed: HTTP 503 Service Unavailable.",
    ]);
    expect(messages.join("\n")).not.toContain(fakeKey);
  });

  it("gives up on a voice that never starts answering", async () => {
    vi.useFakeTimers();
    try {
      const tts = createTextToSpeech(elevenlabsConfig(), { fetch: silentFetch() });
      const said = tts.synthesize("Hi").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await said).toBeInstanceOf(RequestTimeout);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops downloading once the speech is stopped", async () => {
    let aborted = false;
    const fetch = async (_url: string, init: RequestInit) => {
      init.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return streamResponse([new Uint8Array(4800)]);
    };
    const stop = new AbortController();
    const stream = await createTextToSpeech(elevenlabsConfig(), { fetch }).synthesize(
      "Hi",
      undefined,
      stop.signal,
    );
    stop.abort();
    await collect(stream);
    expect(aborted).toBe(true);
  });
});
