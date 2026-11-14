import { describe, expect, it } from "vitest";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { isLocal } from "../../src/voice/provider.js";
import { createSpeechToText } from "../../src/voice/speech-to-text/index.js";
import { speechToTextProviders } from "../../src/voice/speech-to-text/providers.js";
import { createTextToSpeech } from "../../src/voice/text-to-speech/index.js";
import { textToSpeechProviders } from "../../src/voice/text-to-speech/providers.js";

const modelsDir = "/home/user/.varys/models";
const lists = { textToSpeech: textToSpeechProviders, speechToText: speechToTextProviders };

describe("voice providers", () => {
  for (const [kind, providers] of Object.entries(lists)) {
    it(`lists each ${kind} provider once, by a name config.json can use`, () => {
      const names = providers.map((provider) => provider.name);
      expect(new Set(names).size).toBe(names.length);
      for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(names[0]).toBe("openai");
    });

    it(`gives every ${kind} provider either a key or models, and defaults for every setting`, () => {
      for (const provider of providers) {
        expect(isLocal(provider) !== (provider.key !== undefined)).toBe(true);
        const config = parseVoiceConfig(
          { voice: { [kind]: { provider: provider.name } } },
          { env: {}, modelsDir },
        );
        expect(config.settings[kind as keyof typeof lists].provider).toBe(provider.name);
        expect(config.settings[kind as keyof typeof lists].providers[provider.name]).toBeDefined();
      }
    });
  }

  it("says where the key goes when a cloud provider has none", () => {
    const config = parseVoiceConfig({}, { env: {}, modelsDir });
    expect(() => createTextToSpeech(config)).toThrow(
      'OpenAI text-to-speech needs an API key. Set "openai.apiKey" in ~/.varys/config.json or ' +
        'the OPENAI_API_KEY environment variable, or set "voice.textToSpeech.provider" to "kokoro".',
    );
    expect(() => createSpeechToText(config)).toThrow(
      'OpenAI speech-to-text needs an API key. Set "openai.apiKey" in ~/.varys/config.json or ' +
        'the OPENAI_API_KEY environment variable, or set "voice.speechToText.provider" to "parakeet".',
    );
  });

  it("makes the picked provider with its own settings", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const config = parseVoiceConfig(
      { voice: { textToSpeech: { openai: { voice: "ash" } } } },
      { env: { OPENAI_API_KEY: "test-key-not-real" }, modelsDir },
    );
    const tts = createTextToSpeech(config, {
      fetch: async (url, init) => {
        requests.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(new Uint8Array(4800));
      },
    });
    for await (const _ of await tts.synthesize("Hello.")) {
      // Read it all.
    }
    expect(requests).toEqual([
      {
        url: "https://api.openai.com/v1/audio/speech",
        body: expect.objectContaining({ voice: "ash", input: "Hello." }),
      },
    ]);
  });
});
