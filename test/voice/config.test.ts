import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadVoiceConfig,
  parseVoiceConfig,
  spokenLanguage,
  type VoiceConfig,
} from "../../src/voice/config.js";
import { VoiceConfigError } from "../../src/voice/config-values.js";
import { settingsOf } from "../../src/voice/provider.js";
import { openaiSpeechToText } from "../../src/voice/speech-to-text/openai.js";
import { kokoroTextToSpeech } from "../../src/voice/text-to-speech/kokoro.js";
import { conversationalStyle, openaiTextToSpeech } from "../../src/voice/text-to-speech/openai.js";

const fakeKey = "test-key-not-real";
const modelsDir = "/home/user/.varys/models";

const openaiVoice = (config: VoiceConfig) =>
  settingsOf(config.settings.textToSpeech, openaiTextToSpeech);

describe("voice config", () => {
  it("defaults to OpenAI speech with the marin voice, in a conversational style", () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    expect(config.settings.textToSpeech).toEqual({
      provider: "openai",
      providers: {
        openai: { model: "gpt-4o-mini-tts", voice: "marin", instructions: conversationalStyle },
        kokoro: { voice: "af_heart", speed: 1 },
        elevenlabs: { voice: "OZ0L6eISlOejga3XjDFt", model: "eleven_flash_v2_5" },
      },
    });
    expect(config.openaiApiKey).toBeUndefined();
  });

  it("turns the speaking style off with an empty one", () => {
    const config = parseVoiceConfig(
      { voice: { textToSpeech: { openai: { instructions: "" } } } },
      { env: {}, modelsDir },
    );
    expect(openaiVoice(config).instructions).toBeUndefined();
  });

  it("speaks answers in the live voice's own voice unless another is set", () => {
    const live = { liveConversation: { openai: { voice: "cedar" } } };
    const same = parseVoiceConfig({ voice: live }, { env: {}, modelsDir });
    expect(openaiVoice(same).voice).toBe("cedar");
    const own = parseVoiceConfig(
      { voice: { ...live, textToSpeech: { openai: { voice: "ash" } } } },
      { env: {}, modelsDir },
    );
    expect(openaiVoice(own).voice).toBe("ash");
  });

  it("defaults to OpenAI transcription with Varys as a keyword hint", () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    expect(config.settings.speechToText).toEqual({
      provider: "openai",
      providers: {
        openai: { model: "gpt-transcribe", keywords: ["Varys"], languages: [] },
        parakeet: { keywords: ["Varys"] },
      },
    });
  });

  it("reads the language the user speaks, as a language code", () => {
    const read = (language: unknown) =>
      parseVoiceConfig({ voice: { language } }, { env: {}, modelsDir }).settings.language;
    expect(parseVoiceConfig({}, { env: {}, modelsDir }).settings.language).toBeUndefined();
    expect(read("sv")).toEqual({ tag: "sv", name: "Swedish" });
    expect(read("EN-gb")).toEqual({ tag: "en-GB", name: "British English" });
    expect(read("pt-BR")).toEqual({ tag: "pt-BR", name: "Brazilian Portuguese" });
    for (const bad of ["swedish", "xx", "", 7]) {
      expect(() => read(bad)).toThrow(
        'voice.language must be a language code such as "en", "sv", "de" or "pt-BR"',
      );
    }
  });

  it("reads the language leniently for the agent, leaving a bad one to the voice", () => {
    expect(spokenLanguage({ voice: { language: "de" } })).toEqual({ tag: "de", name: "German" });
    expect(spokenLanguage({ voice: { language: "german" } })).toBeUndefined();
    expect(spokenLanguage({})).toBeUndefined();
  });

  it("hints OpenAI's transcription with the language, unless its own list is set", () => {
    const openaiEars = (voice: Record<string, unknown>) =>
      settingsOf(
        parseVoiceConfig({ voice }, { env: {}, modelsDir }).settings.speechToText,
        openaiSpeechToText,
      ).languages;
    expect(openaiEars({ language: "pt-BR" })).toEqual(["pt"]);
    expect(
      openaiEars({ language: "sv", speechToText: { openai: { languages: ["sv", "en"] } } }),
    ).toEqual(["sv", "en"]);
  });

  it("has wake word defaults and validates their range", () => {
    expect(parseVoiceConfig({}, { env: {}, modelsDir }).settings.wakeWord).toEqual({
      threshold: 0.1,
      boost: 2,
      gain: 2,
    });
    expect(() =>
      parseVoiceConfig({ voice: { wakeWord: { threshold: 1.5 } } }, { env: {}, modelsDir }),
    ).toThrow("voice.wakeWord.threshold must be between 0.01 and 0.99");
    expect(() =>
      parseVoiceConfig({ voice: { wakeWord: { gain: 0.5 } } }, { env: {}, modelsDir }),
    ).toThrow("voice.wakeWord.gain must be between 1 and 8");
  });

  it("has command capture defaults and validates their range", () => {
    expect(parseVoiceConfig({}, { env: {}, modelsDir }).settings.commandCapture).toEqual({
      pauseMs: 800,
      listenTimeoutMs: 6000,
      maxCommandMs: 15_000,
    });
    expect(() =>
      parseVoiceConfig({ voice: { commandCapture: { pauseMs: 50 } } }, { env: {}, modelsDir }),
    ).toThrow("voice.commandCapture.pauseMs must be between 200 and 3000");
  });

  it("accepts Parakeet for local transcription", () => {
    const config = parseVoiceConfig(
      { voice: { speechToText: { provider: "parakeet" } } },
      { env: {}, modelsDir },
    );
    expect(config.settings.speechToText.provider).toBe("parakeet");
  });

  it("defaults live conversations to GPT-Live with the marin voice", () => {
    expect(parseVoiceConfig({}, { env: {}, modelsDir }).settings.liveConversation).toEqual({
      provider: "openai",
      openai: { model: "gpt-live-1", voice: "marin" },
    });
  });

  it("reads provider choices and per-provider settings", () => {
    const config = parseVoiceConfig(
      {
        voice: {
          textToSpeech: {
            provider: "kokoro",
            openai: { voice: "cedar", instructions: "Speak calmly." },
            kokoro: { voice: "bf_emma", speed: 1.2 },
          },
        },
        unrelated: { setting: true },
      },
      { env: {}, modelsDir },
    );
    expect(config.settings.textToSpeech.provider).toBe("kokoro");
    expect(openaiVoice(config)).toEqual({
      model: "gpt-4o-mini-tts",
      voice: "cedar",
      instructions: "Speak calmly.",
    });
    expect(settingsOf(config.settings.textToSpeech, kokoroTextToSpeech)).toEqual({
      voice: "bf_emma",
      speed: 1.2,
    });
  });

  it("prefers the key in config.json over the environment", () => {
    const config = parseVoiceConfig(
      { openai: { apiKey: fakeKey } },
      { env: { OPENAI_API_KEY: "from-env" }, modelsDir },
    );
    expect(config.openaiApiKey?.reveal()).toBe(fakeKey);
  });

  it("falls back to OPENAI_API_KEY", () => {
    const config = parseVoiceConfig({}, { env: { OPENAI_API_KEY: fakeKey }, modelsDir });
    expect(config.openaiApiKey?.reveal()).toBe(fakeKey);
  });

  it("never prints the key when the config is logged or serialized", () => {
    const config = parseVoiceConfig({}, { env: { OPENAI_API_KEY: fakeKey }, modelsDir });
    expect(JSON.stringify(config)).not.toContain(fakeKey);
    expect(inspect(config, { depth: 5 })).not.toContain(fakeKey);
    expect(`${config.openaiApiKey}`).not.toContain(fakeKey);
  });

  it("rejects unknown providers with the setting's path", () => {
    expect(() =>
      parseVoiceConfig({ voice: { textToSpeech: { provider: "acme" } } }, { env: {}, modelsDir }),
    ).toThrow(
      new VoiceConfigError(
        'voice.textToSpeech.provider must be one of "openai", "kokoro", "elevenlabs"',
      ),
    );
    expect(() =>
      parseVoiceConfig({ voice: { speechToText: { provider: "acme" } } }, { env: {}, modelsDir }),
    ).toThrow(
      new VoiceConfigError('voice.speechToText.provider must be one of "openai", "parakeet"'),
    );
  });

  it("checks the settings of a provider that isn't picked too", () => {
    expect(() =>
      parseVoiceConfig(
        { voice: { textToSpeech: { provider: "openai", kokoro: { voice: 3 } } } },
        { env: {}, modelsDir },
      ),
    ).toThrow("voice.textToSpeech.kokoro.voice must be a non-empty string");
  });

  it("treats the empty key setup leaves as no key", () => {
    const config = parseVoiceConfig({ openai: { apiKey: " " } }, { env: {}, modelsDir });
    expect(config.openaiApiKey).toBeUndefined();
    expect(config.keys).toEqual({});
    const fromEnv = parseVoiceConfig(
      { openai: { apiKey: "" } },
      { env: { OPENAI_API_KEY: fakeKey }, modelsDir },
    );
    expect(fromEnv.keys.openai?.reveal()).toBe(fakeKey);
  });

  it("rejects out-of-range Kokoro speed", () => {
    expect(() =>
      parseVoiceConfig(
        { voice: { textToSpeech: { kokoro: { speed: 5 } } } },
        { env: {}, modelsDir },
      ),
    ).toThrow("voice.textToSpeech.kokoro.speed must be between 0.5 and 2");
  });
});

describe("loadVoiceConfig", () => {
  let home: string | undefined;

  afterEach(async () => {
    if (home !== undefined) await rm(home, { recursive: true, force: true });
    home = undefined;
  });

  it("uses defaults when config.json does not exist", async () => {
    home = await mkdtemp(join(tmpdir(), "varys-voice-"));
    const config = await loadVoiceConfig({ VARYS_HOME: home });
    expect(config.settings.textToSpeech.provider).toBe("openai");
    expect(config.modelsDir).toBe(join(home, "models"));
  });

  it("reads config.json from VARYS_HOME", async () => {
    home = await mkdtemp(join(tmpdir(), "varys-voice-"));
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ voice: { textToSpeech: { provider: "kokoro" } } }),
    );
    const config = await loadVoiceConfig({ VARYS_HOME: home });
    expect(config.settings.textToSpeech.provider).toBe("kokoro");
  });

  it("reports invalid JSON", async () => {
    home = await mkdtemp(join(tmpdir(), "varys-voice-"));
    await writeFile(join(home, "config.json"), "{ not json");
    await expect(loadVoiceConfig({ VARYS_HOME: home })).rejects.toThrow(
      "config.json is not valid JSON",
    );
  });
});
