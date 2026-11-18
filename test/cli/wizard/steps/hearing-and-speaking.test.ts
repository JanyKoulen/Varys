import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Choice, type Prompter, skipped } from "../../../../src/cli/wizard/prompts.js";
import {
  type HearingAndSpeakingDependencies,
  hearingAndSpeakingStep,
} from "../../../../src/cli/wizard/steps/hearing-and-speaking.js";
import type { KeyCheck } from "../../../../src/setup/key-check.js";
import type { ProviderKey } from "../../../../src/voice/provider.js";

interface Asked {
  question: string;
  labels: string[];
  details: (string | undefined)[];
  initial: string | undefined;
}

/** Answers in order, a select by its choice's label, and keeps what the step showed and asked. */
function scripted(answers: unknown[]) {
  const shown: string[] = [];
  const asked: Asked[] = [];
  const next = (question: string) => {
    if (answers.length === 0) throw new Error(`No answer left for "${question}"`);
    return answers.shift();
  };
  const prompter = {
    paint: (text: string) => text,
    say: (text: string) => shown.push(text),
    done: (text: string) => shown.push(`✓ ${text}`),
    problem: (text: string) => shown.push(`! ${text}`),
    note: (text: string) => shown.push(`- ${text}`),
    heading: (text: string) => shown.push(`# ${text}`),
    select: async <T>(question: string, choices: Choice<T>[], initial = 0) => {
      asked.push({
        question,
        labels: choices.map((choice) => choice.label),
        details: choices.map((choice) => choice.detail),
        initial: choices[initial]?.label,
      });
      const answer = next(question || choices.map((choice) => choice.label).join("/"));
      return answer === skipped
        ? skipped
        : choices.find((choice) => choice.label === answer)?.value;
    },
    secret: async (question: string) => {
      shown.push(`? ${question}`);
      return next(question);
    },
  } as unknown as Prompter;
  return { prompter, shown, asked };
}

describe("how Varys hears and speaks", () => {
  let dir: string;
  let checked: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "varys-ears-"));
    checked = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const configPath = () => join(dir, "config.json");
  const saved = async () => JSON.parse(await readFile(configPath(), "utf8"));
  /** Every key works but `bad`; each check is kept as "service:key". */
  const deps = (
    env: NodeJS.ProcessEnv = {},
    check: (key: string) => KeyCheck = (key) =>
      key === "bad" ? { ok: false, rejected: true, detail: "HTTP 401" } : { ok: true },
  ): HearingAndSpeakingDependencies => ({
    configPath: configPath(),
    modelsDir: join(dir, "models"),
    env,
    checkKey: async (service: ProviderKey, key: string) => {
      checked.push(`${service.service}:${key}`);
      return check(key);
    },
  });

  it("offers the pairs Varys has, then mix and match", async () => {
    const { prompter, asked } = scripted(["This computer for both"]);
    await hearingAndSpeakingStep(prompter, deps());
    expect(asked[0]?.labels).toEqual([
      "OpenAI for both",
      "This computer for both",
      "Mix and match",
    ]);
    expect(asked[0]?.details[1]).toBe("free and private, a little slower. A 620 MB download.");
    // OpenAI is the default.
    expect(asked[0]?.initial).toBe("OpenAI for both");
  });

  it("stays on this computer without asking for any key", async () => {
    const { prompter, shown } = scripted(["This computer for both"]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "kokoro"]);
    expect(checked).toEqual([]);
    expect((await saved()).voice).toEqual({
      speechToText: { provider: "parakeet" },
      textToSpeech: { provider: "kokoro" },
    });
    expect(shown).toContain(
      "✓ Varys hears you and speaks on this computer: nothing you say leaves it",
    );
  });

  it("asks one OpenAI key for both, checks it and saves it", async () => {
    const { prompter, shown } = scripted(["OpenAI for both", "sk-good"]);
    await hearingAndSpeakingStep(prompter, deps());
    expect(shown.filter((line) => line === "? OpenAI key (hidden):")).toHaveLength(1);
    expect(checked).toEqual(["openai:sk-good"]);
    expect((await saved()).openai).toEqual({ apiKey: "sk-good" });
    expect(shown).toContain("✓ Varys hears you and speaks with OpenAI");
  });

  it("keeps a working key from the environment where it is", async () => {
    const { prompter, shown } = scripted(["OpenAI for both"]);
    await hearingAndSpeakingStep(prompter, deps({ OPENAI_API_KEY: "sk-env" }));
    expect(shown).toContain(
      "✓ Your OpenAI key works (from the OPENAI_API_KEY environment variable)",
    );
    expect((await saved()).openai).toBeUndefined();
  });

  it("mixes: hears on this computer and speaks with ElevenLabs, with its own key", async () => {
    const { prompter, shown, asked } = scripted([
      "Mix and match",
      "Parakeet",
      "ElevenLabs",
      "el-good",
    ]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect(asked[1]).toMatchObject({
      question: "How should Varys hear you?",
      labels: ["OpenAI", "Parakeet"],
    });
    expect(asked[1]?.details[1]).toBe(
      "accurate in English, works offline. Free, on this computer, a 487 MB download.",
    );
    expect(asked[2]?.labels).toEqual(["OpenAI", "Kokoro", "ElevenLabs"]);
    expect(asked[2]?.details[2]).toBe(
      "the most lifelike voices. Paid per use, your ElevenLabs key.",
    );
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "elevenlabs"]);
    expect(checked).toEqual(["elevenlabs:el-good"]);
    const config = await saved();
    expect(config.elevenlabs).toEqual({ apiKey: "el-good" });
    expect(config.openai).toBeUndefined();
    expect(shown).toContain(
      "✓ Varys hears you with Parakeet, on this computer, and speaks with ElevenLabs",
    );
  });

  it("never leaves Varys deaf: no key gives way to this computer, for what needed it", async () => {
    const { prompter, shown } = scripted(["Mix and match", "OpenAI", "ElevenLabs", skipped]);
    const ears = await hearingAndSpeakingStep(prompter, deps({ OPENAI_API_KEY: "sk-env" }));
    // OpenAI still hears; only the voice that needed ElevenLabs' key moves.
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["openai", "kokoro"]);
    expect(shown).toContain(
      "- No ElevenLabs key, so Varys uses Kokoro on this computer. Run `varys setup` again to add one later.",
    );
  });

  it("offers another try or this computer when a key is turned down", async () => {
    const { prompter, shown } = scripted([
      "OpenAI for both",
      "bad",
      "Try another key",
      "bad",
      "Use Parakeet and Kokoro on this computer instead",
    ]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect(
      shown.filter((line) => line === "! OpenAI turned that key down (HTTP 401)."),
    ).toHaveLength(2);
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "kokoro"]);
    expect(await saved()).not.toHaveProperty("openai");
  });

  it("saves a key it couldn't check, and says so", async () => {
    const { prompter, shown } = scripted(["OpenAI for both", "sk-maybe"]);
    await hearingAndSpeakingStep(
      prompter,
      deps({}, () => ({ ok: false, rejected: false, detail: "no answer within 5 seconds" })),
    );
    expect(shown).toContain(
      "- Couldn't reach OpenAI to check it (no answer within 5 seconds); saved it anyway.",
    );
    expect((await saved()).openai).toEqual({ apiKey: "sk-maybe" });
  });

  it("asks for a real key when config.json holds a placeholder", async () => {
    await writeFile(configPath(), JSON.stringify({ openai: { apiKey: "sk-..." } }));
    const { prompter, shown } = scripted(["OpenAI for both", "sk-real"]);
    await hearingAndSpeakingStep(prompter, deps());
    expect(shown).toContain(
      '! The OpenAI key in "openai.apiKey" in ~/.varys/config.json is a placeholder, not a real key.',
    );
    expect(checked).toEqual(["openai:sk-real"]);
  });

  it("starts from what is set, and Esc keeps it", async () => {
    await writeFile(
      configPath(),
      JSON.stringify({
        elevenlabs: { apiKey: "el-set" },
        voice: {
          speechToText: { provider: "parakeet" },
          textToSpeech: { provider: "elevenlabs", elevenlabs: { voice: "v1" } },
        },
      }),
    );
    const { prompter, asked } = scripted(["Mix and match", skipped, skipped]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect(asked.map((question) => question.initial)).toEqual([
      "Mix and match",
      "Parakeet",
      "ElevenLabs",
    ]);
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "elevenlabs"]);
    expect(checked).toEqual(["elevenlabs:el-set"]);
    // The voice's own settings stay.
    expect((await saved()).voice.textToSpeech).toEqual({
      provider: "elevenlabs",
      elevenlabs: { voice: "v1" },
    });
  });
});
