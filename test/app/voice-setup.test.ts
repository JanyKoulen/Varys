import { describe, expect, it } from "vitest";
import { chooseVoice, type VoiceSetupDependencies } from "../../src/app/voice-setup.js";
import type { KeyCheck } from "../../src/setup/key-check.js";
import { parseVoiceConfig } from "../../src/voice/config.js";
import { createTextToSpeech } from "../../src/voice/text-to-speech/index.js";
import { fakeSpeechToText, fakeTextToSpeech } from "../fakes.js";

function config(raw: unknown, key?: string) {
  return parseVoiceConfig(raw, {
    env: key === undefined ? {} : { OPENAI_API_KEY: key },
    modelsDir: "/home/user/.varys/models",
  });
}

function deps(
  options: { kokoro?: boolean; parakeet?: boolean; check?: KeyCheck; system?: boolean } = {},
) {
  const created: string[] = [];
  const checked: string[] = [];
  const dependencies: VoiceSetupDependencies = {
    createTextToSpeech: (c) => {
      created.push(`tts:${c.settings.textToSpeech.provider}`);
      return fakeTextToSpeech();
    },
    createSpeechToText: (c) => {
      created.push(`stt:${c.settings.speechToText.provider}`);
      return fakeSpeechToText();
    },
    localModels: async () => ({
      kokoro: options.kokoro ?? false,
      parakeet: options.parakeet ?? false,
    }),
    checkKey: async (key) => {
      checked.push(key);
      return options.check ?? { ok: true };
    },
    systemVoice: async () =>
      options.system ? { label: "macOS voice", textToSpeech: fakeTextToSpeech() } : undefined,
  };
  return { dependencies, created, checked };
}

async function choose(
  raw: unknown,
  key: string | undefined,
  d: ReturnType<typeof deps>,
  extra: { keyIsPlaceholder?: boolean } = {},
) {
  const warnings: string[] = [];
  const choice = await chooseVoice(
    config(raw, key),
    {
      warn: (line) => warnings.push(line),
      log: () => {},
      keySource: "the OPENAI_API_KEY environment variable",
      ...(extra.keyIsPlaceholder === undefined ? {} : { keyIsPlaceholder: extra.keyIsPlaceholder }),
    },
    d.dependencies,
  );
  return { choice, warnings };
}

describe("chooseVoice", () => {
  it("uses OpenAI with local backups when the key works and the models are installed", async () => {
    const d = deps({ kokoro: true, parakeet: true });
    const { choice, warnings } = await choose({}, "sk-good", d);
    expect(warnings).toEqual([]);
    expect(d.checked).toEqual(["sk-good"]);
    expect(choice.openaiUsable).toBe(true);
    expect(choice.status).toEqual(["openai voice (kokoro as backup)"]);
    expect(choice.transcription).toBe("openai, parakeet as backup");
    // Conversations can go on with Parakeet when OpenAI can't be reached.
    expect(choice.localTranscription).toBe(true);
    // OpenAI transcribes, so nearby speech is heard on this computer first.
    expect(choice.transcribesHere).toBeUndefined();
    expect(d.created.sort()).toEqual(["stt:openai", "stt:parakeet", "tts:kokoro", "tts:openai"]);
  });

  it("keeps the OpenAI voice when the backup Kokoro voice is misspelt", async () => {
    const d = deps({ kokoro: true, system: true });
    const made = d.dependencies.createTextToSpeech;
    // The real Kokoro voice, which checks its settings when it is made.
    d.dependencies.createTextToSpeech = (c) =>
      c.settings.textToSpeech.provider === "kokoro" ? createTextToSpeech(c) : made(c);
    const { choice, warnings } = await choose(
      { voice: { textToSpeech: { kokoro: { voice: "af_hart" } } } },
      "sk-good",
      d,
    );
    expect(choice.textToSpeech).toBeDefined();
    expect(choice.liveVoice).toBe(true);
    expect(choice.status).toEqual(["openai voice (macOS voice as backup)"]);
    expect(warnings).toEqual([
      'The local Kokoro voice isn\'t used as a backup: Unknown Kokoro voice "af_hart". Try "af_heart", "am_michael" or "bf_emma".',
    ]);
  });

  it("backs OpenAI up with the computer's own voice when Kokoro isn't installed", async () => {
    const d = deps({ system: true });
    const { choice, warnings } = await choose({}, "sk-test", d);
    expect(choice.status).toContain("openai voice (macOS voice as backup)");
    expect(choice.liveVoice).toBe(true);
    expect(warnings).toEqual([]);
    expect(choice.problem).toBeUndefined();
  });

  it("speaks with the computer's own voice when the key is rejected and Kokoro is missing", async () => {
    const d = deps({ system: true, check: { ok: false, rejected: true, detail: "401" } });
    const { choice } = await choose({}, "sk-bad", d);
    expect(choice.textToSpeech).toBeDefined();
    expect(choice.status).toContain("macOS voice (instead of OpenAI)");
  });

  it("switches to the local models when OpenAI rejects the key", async () => {
    const d = deps({
      kokoro: true,
      parakeet: true,
      check: { ok: false, rejected: true, detail: "HTTP 401" },
    });
    const { choice, warnings } = await choose({}, "sk-stale", d);
    expect(warnings[0]).toContain(
      "OpenAI rejected the API key from the OPENAI_API_KEY environment variable",
    );
    expect(warnings.join("\n")).not.toContain("sk-stale");
    expect(choice.openaiUsable).toBe(false);
    expect(choice.status).toEqual(["kokoro voice (instead of OpenAI)"]);
    expect(choice.transcription).toBe("parakeet, instead of OpenAI");
    expect(choice.transcribesHere).toBe(true);
    expect(d.created).not.toContain("tts:openai");
    // Said out loud too: the terminal's warning goes unseen from across the room.
    expect(choice.problem).toBe(
      "By the way, OpenAI turned down my API key, so I'm using the voice on this computer. Run varys setup in a terminal to give me a new key.",
    );
  });

  it("says what's off when OpenAI can't be used and nothing local is installed", async () => {
    const d = deps({ check: { ok: false, rejected: true, detail: "HTTP 401" } });
    const { choice, warnings } = await choose({}, "sk-stale", d);
    expect(choice.textToSpeech).toBeUndefined();
    expect(choice.speechToText).toBeUndefined();
    expect(warnings.slice(1)).toEqual([
      "Speech output is off until the OpenAI key is fixed, or install the local voice with `varys setup --local`.",
      "Spoken commands are off until the OpenAI key is fixed, or install local transcription with `varys setup --local`.",
    ]);
  });

  it("never sends a placeholder key to OpenAI", async () => {
    const d = deps({ kokoro: true });
    const { choice } = await choose({}, "sk-...", d, { keyIsPlaceholder: true });
    expect(d.checked).toEqual([]);
    expect(choice.openaiUsable).toBe(false);
    expect(choice.status).toEqual(["kokoro voice (instead of OpenAI)"]);
  });

  it("says why it uses the local voices when there is no key", async () => {
    const { choice, warnings } = await choose(
      {},
      undefined,
      deps({ kokoro: true, parakeet: true }),
    );
    expect(choice.status).toEqual(["kokoro voice (instead of OpenAI)"]);
    expect(warnings).toEqual([
      expect.stringContaining("No OpenAI key, so Varys uses the voices on this computer"),
    ]);
  });

  it("explains a missing key", async () => {
    const { warnings } = await choose({}, undefined, deps());
    expect(warnings[0]).toContain("OpenAI voices need an API key");
  });

  it("carries on when the key can't be checked", async () => {
    const d = deps({ check: { ok: false, rejected: false, detail: "fetch failed" } });
    const { choice, warnings } = await choose({}, "sk-good", d);
    expect(warnings).toEqual(["Could not check the OpenAI key (fetch failed); trying it anyway."]);
    expect(choice.openaiUsable).toBe(true);
  });

  it("doesn't ask OpenAI anything when local voices are configured", async () => {
    const d = deps();
    const { choice } = await choose(
      { voice: { textToSpeech: { provider: "kokoro" }, speechToText: { provider: "parakeet" } } },
      "sk-good",
      d,
    );
    expect(d.checked).toEqual([]);
    expect(choice.status).toEqual(["kokoro voice"]);
    expect(choice.transcription).toBe("parakeet");
    expect(choice.transcribesHere).toBe(true);
  });

  it("speaks with another cloud voice by name, backed up locally, without asking OpenAI", async () => {
    const d = deps({ kokoro: true, parakeet: true });
    const { choice, warnings } = await choose(
      {
        elevenlabs: { apiKey: "test-elevenlabs-key" },
        voice: { textToSpeech: { provider: "elevenlabs" }, speechToText: { provider: "parakeet" } },
      },
      undefined,
      d,
    );
    expect(warnings).toEqual([]);
    expect(d.checked).toEqual([]);
    expect(choice.liveVoice).toBe(false);
    expect(choice.status).toEqual(["elevenlabs voice (kokoro as backup)"]);
    expect(choice.transcription).toBe("parakeet");
    expect(d.created.sort()).toEqual(["stt:parakeet", "tts:elevenlabs", "tts:kokoro"]);
  });

  it("keeps OpenAI's transcription and live voice next to another cloud voice", async () => {
    const d = deps();
    const { choice } = await choose(
      {
        elevenlabs: { apiKey: "test-elevenlabs-key" },
        voice: { textToSpeech: { provider: "elevenlabs" } },
      },
      "sk-good",
      d,
    );
    expect(d.checked).toEqual(["sk-good"]);
    expect(choice.liveVoice).toBe(true);
    expect(choice.status).toEqual(["elevenlabs voice"]);
    expect(choice.transcription).toBe("openai");
    expect(choice.localTranscription).toBeUndefined();
  });

  it("says where another cloud voice's key goes, and speaks locally meanwhile", async () => {
    const { choice, warnings } = await choose(
      {
        voice: { textToSpeech: { provider: "elevenlabs" }, speechToText: { provider: "parakeet" } },
      },
      undefined,
      deps({ kokoro: true, parakeet: true }),
    );
    expect(choice.status).toEqual(["kokoro voice (instead of ElevenLabs)"]);
    expect(warnings).toEqual([
      'No ElevenLabs key, so Varys speaks with the local Kokoro voice. Put your key in "elevenlabs.apiKey" in ~/.varys/config.json or set ELEVENLABS_API_KEY (keys are at https://elevenlabs.io/app/settings/api-keys).',
    ]);
    const silent = await choose(
      {
        voice: { textToSpeech: { provider: "elevenlabs" }, speechToText: { provider: "parakeet" } },
      },
      undefined,
      deps({ parakeet: true }),
    );
    expect(silent.choice.textToSpeech).toBeUndefined();
    expect(silent.warnings).toEqual([
      'Speech output is off: ElevenLabs voices need an API key (ELEVENLABS_API_KEY or "elevenlabs.apiKey").',
    ]);
  });
});
