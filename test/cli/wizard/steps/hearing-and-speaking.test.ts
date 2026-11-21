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

describe("how Varys speaks and listens", () => {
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

  it("asks how Varys speaks, then how it listens, each from every provider", async () => {
    const { prompter, asked, shown } = scripted(["Kokoro (local)", "Parakeet (local)"]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect(shown[0]).toBe("# Voice");
    expect(asked[0]).toMatchObject({
      question: "How should Varys speak?",
      labels: ["OpenAI", "Kokoro (local)", "ElevenLabs"],
      details: [
        "Natural and quick. Paid, needs an OpenAI API key.",
        "A clear voice, a moment slower. Free, 132 MB download.",
        "The most lifelike voices. Paid, needs an ElevenLabs API key.",
      ],
      // OpenAI is the default.
      initial: "OpenAI",
    });
    expect(asked[1]).toMatchObject({
      question: "How should Varys listen?",
      labels: ["OpenAI", "Parakeet (local)"],
      details: [
        "Handles accents and noise well. Paid, needs an OpenAI API key.",
        "Accurate in English, works offline. Free, 487 MB download.",
      ],
    });
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "kokoro"]);
    expect(checked).toEqual([]);
    expect((await saved()).voice).toEqual({
      speechToText: { provider: "parakeet" },
      textToSpeech: { provider: "kokoro" },
    });
    expect(shown).toContain(
      "✓ Varys speaks and listens on this computer, so nothing you say leaves it",
    );
  });

  it("asks for an OpenAI key once, and uses it for listening too", async () => {
    const { prompter, shown, asked } = scripted(["OpenAI", "sk-good", "OpenAI"]);
    await hearingAndSpeakingStep(prompter, deps());
    expect(shown.filter((line) => line === "? OpenAI key (hidden):")).toHaveLength(1);
    expect(checked).toEqual(["openai:sk-good"]);
    expect(asked[1]?.details[0]).toBe(
      "Handles accents and noise well. Paid, uses your OpenAI key.",
    );
    expect(shown).toContain("✓ Uses the same OpenAI key");
    expect((await saved()).openai).toEqual({ apiKey: "sk-good" });
    expect(shown).toContain("✓ Varys speaks and listens with OpenAI");
  });

  it("keeps a working key from the environment where it is", async () => {
    const { prompter, shown, asked } = scripted(["OpenAI", "OpenAI"]);
    await hearingAndSpeakingStep(prompter, deps({ OPENAI_API_KEY: "sk-env" }));
    expect(asked[0]?.details[0]).toBe("Natural and quick. Paid, uses your OpenAI key.");
    expect(shown).toContain(
      "✓ Your OpenAI key works (from the OPENAI_API_KEY environment variable)",
    );
    expect(checked).toEqual(["openai:sk-env"]);
    expect((await saved()).openai).toBeUndefined();
  });

  it("speaks with ElevenLabs and listens on this computer, with only ElevenLabs' key", async () => {
    const { prompter, shown } = scripted(["ElevenLabs", "el-good", "Parakeet (local)"]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "elevenlabs"]);
    expect(checked).toEqual(["elevenlabs:el-good"]);
    const config = await saved();
    expect(config.elevenlabs).toEqual({ apiKey: "el-good" });
    expect(config.openai).toBeUndefined();
    expect(shown).toContain(
      "✓ Varys speaks with ElevenLabs and listens with Parakeet on this computer",
    );
  });

  it("goes back to the question when the user has no key", async () => {
    const { prompter, asked } = scripted(["ElevenLabs", skipped, "Kokoro (local)", "OpenAI"]);
    const ears = await hearingAndSpeakingStep(prompter, deps({ OPENAI_API_KEY: "sk-env" }));
    expect(asked.map((question) => question.question)).toEqual([
      "How should Varys speak?",
      "How should Varys speak?",
      "How should Varys listen?",
    ]);
    expect(asked[1]?.initial).toBe("Kokoro (local)");
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["openai", "kokoro"]);
  });

  it("never leaves Varys deaf: Esc without a key gives way to this computer, asked once", async () => {
    const { prompter, shown } = scripted([skipped, skipped, skipped]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "kokoro"]);
    expect(shown.filter((line) => line === "? OpenAI key (hidden):")).toHaveLength(1);
    expect(shown).toContain(
      "- No OpenAI key, so Varys uses Kokoro on this computer. Run `varys setup voice` to add one later.",
    );
    expect(shown).toContain("- Varys uses Parakeet on this computer.");
  });

  it("offers another try or another choice when a key is turned down", async () => {
    const { prompter, shown } = scripted([
      "OpenAI",
      "bad",
      "Try another key",
      "bad",
      "Choose another way to speak",
      "Kokoro (local)",
      "Parakeet (local)",
    ]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect(
      shown.filter((line) => line === "! OpenAI turned that key down (HTTP 401)."),
    ).toHaveLength(2);
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "kokoro"]);
    expect(await saved()).not.toHaveProperty("openai");
  });

  it("saves a key it couldn't check, and says so", async () => {
    const { prompter, shown } = scripted(["OpenAI", "sk-maybe", "OpenAI"]);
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
    const { prompter, shown } = scripted(["OpenAI", "sk-real", "OpenAI"]);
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
    const { prompter, asked } = scripted([skipped, skipped]);
    const ears = await hearingAndSpeakingStep(prompter, deps());
    expect(asked.map((question) => question.initial)).toEqual(["ElevenLabs", "Parakeet (local)"]);
    expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "elevenlabs"]);
    expect(checked).toEqual(["elevenlabs:el-set"]);
    // The voice's own settings stay.
    expect((await saved()).voice.textToSpeech).toEqual({
      provider: "elevenlabs",
      elevenlabs: { voice: "v1" },
    });
  });

  describe("on Quick", () => {
    it("takes OpenAI for speaking and listening without asking when its key is there", async () => {
      const { prompter, shown, asked } = scripted([]);
      await hearingAndSpeakingStep(prompter, deps({ OPENAI_API_KEY: "sk-env" }), { quick: true });
      expect(asked).toEqual([]);
      expect(checked).toEqual(["openai:sk-env"]);
      expect(shown).toContain("✓ Varys speaks and listens with OpenAI");
    });

    it("asks both questions when no key is there", async () => {
      const { prompter, asked } = scripted(["Kokoro (local)", "Parakeet (local)"]);
      await hearingAndSpeakingStep(prompter, deps(), { quick: true });
      expect(asked.map((question) => question.question)).toEqual([
        "How should Varys speak?",
        "How should Varys listen?",
      ]);
    });

    it("moves to this computer when the key there is turned down and none is given", async () => {
      const { prompter, shown, asked } = scripted([skipped]);
      const ears = await hearingAndSpeakingStep(prompter, deps({ OPENAI_API_KEY: "bad" }), {
        quick: true,
      });
      expect(asked).toEqual([]);
      expect([ears.hearing.name, ears.speaking.name]).toEqual(["parakeet", "kokoro"]);
      expect(shown).toContain(
        "- No OpenAI key, so Varys uses Kokoro and Parakeet on this computer. Run `varys setup voice` to add one later.",
      );
      expect(shown).toContain("- To pick other voices, run `varys setup voice`.");
    });
  });
});
