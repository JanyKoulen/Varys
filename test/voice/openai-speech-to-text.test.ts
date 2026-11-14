import { describe, expect, it, vi } from "vitest";
import { RequestTimeout } from "../../src/core/http.js";
import { errorMessage } from "../../src/core/unknown.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { VoiceConfigError } from "../../src/voice/config-values.js";
import { OpenAIRequestError } from "../../src/voice/openai-http.js";
import { createSpeechToText } from "../../src/voice/speech-to-text/index.js";
import { fakeFetch, headerOf, silentFetch } from "./helpers.js";

const fakeKey = "test-key-not-real";
const speech = new Int16Array([0, 16384, -16384, 32767]);

function config(speechToText: Record<string, unknown>, modelsDir = "/home/user/.varys/models") {
  return parseVoiceConfig(
    { openai: { apiKey: fakeKey }, voice: { speechToText } },
    { env: {}, modelsDir },
  );
}

describe("OpenAI speech-to-text", () => {
  it("uploads the audio as 16 kHz WAV with keyword and language hints", async () => {
    const fetch = fakeFetch(Response.json({ text: " Hey Varys, open my pull requests. " }));
    const stt = createSpeechToText(config({ openai: { languages: ["en", "nl"] } }), { fetch });

    expect(await stt.transcribe(speech)).toBe("Hey Varys, open my pull requests.");

    const [request] = fetch.requests;
    expect(request?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(headerOf(request?.init ?? {}, "authorization")).toBe(`Bearer ${fakeKey}`);
    const form = request?.init.body as FormData;
    expect(form.get("model")).toBe("gpt-transcribe");
    expect(form.getAll("keywords[]")).toEqual(["Varys"]);
    expect(form.getAll("languages[]")).toEqual(["en", "nl"]);
    const file = form.get("file") as File;
    expect(file.type).toBe("audio/wav");
    const wav = new DataView(await file.arrayBuffer());
    expect(wav.getUint32(24, true)).toBe(16_000);
    expect(wav.getUint32(40, true)).toBe(speech.length * 2);
    expect(wav.getInt16(44 + 2, true)).toBe(16384);
  });

  it("skips the request for empty audio", async () => {
    const fetch = fakeFetch();
    const stt = createSpeechToText(config({}), { fetch });
    expect(await stt.transcribe(new Int16Array(0))).toBe("");
    expect(fetch.requests).toEqual([]);
  });

  it("surfaces API errors", async () => {
    const fetch = fakeFetch(
      Response.json({ error: { message: "Audio file is too short." } }, { status: 400 }),
    );
    const stt = createSpeechToText(config({}), { fetch });
    await expect(stt.transcribe(speech)).rejects.toThrow(OpenAIRequestError);
  });

  it("gives up on a transcription that never comes back, so a backup can take over", async () => {
    vi.useFakeTimers();
    try {
      const stt = createSpeechToText(config({}), { fetch: silentFetch() });
      const heard = stt.transcribe(speech).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const error = await heard;
      expect(error).toBeInstanceOf(RequestTimeout);
      expect(errorMessage(error)).toBe("OpenAI's transcription did not answer within 15 s");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains how to fix a missing key", () => {
    const noKey = parseVoiceConfig({}, { env: {}, modelsDir: "/home/user/.varys/models" });
    expect(() => createSpeechToText(noKey)).toThrow(VoiceConfigError);
    expect(() => createSpeechToText(noKey)).toThrow(/OPENAI_API_KEY.*parakeet/);
  });

  it("rejects keywords the API would refuse", () => {
    expect(() => config({ openai: { keywords: ["a\nb"] } })).toThrow(
      "voice.speechToText.openai.keywords must not contain <, > or line breaks",
    );
  });
});
