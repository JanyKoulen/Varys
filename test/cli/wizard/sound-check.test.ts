import { describe, expect, it } from "vitest";
import { skipped } from "../../../src/cli/wizard/prompts.js";
import {
  describeTiming,
  type SoundCheckOptions,
  soundCheckStep,
} from "../../../src/cli/wizard/steps/sound-check.js";
import { type FakeVarys, fakeVarys, scripted } from "./fake-varys.js";

const mac = { id: "mac-audio", name: "Mac speakers and mic" };
const phone = { id: "phone", name: "Pixel" };
const livingRoom = { id: "cast-living-room", name: "Living room speaker" };

/** A home with the Mac's own sound, a paired phone, and a Cast speaker. */
const devices = () => ({
  id: "home",
  name: "Home",
  chosen: {},
  using: { microphone: mac, speaker: mac },
  options: { microphone: [mac, phone], speaker: [mac, phone, livingRoom], camera: [] },
});

const options: SoundCheckOptions = {
  name: "User One",
  step: "setup 6 of 8",
  canListen: true,
  canSpeak: true,
  quick: true,
};

/** The user asks the first question as soon as they're asked to. */
const asksAtOnce =
  (varys: FakeVarys, also: () => void = () => {}) =>
  (text: string) => {
    if (text === "Say it out loud") {
      also();
      varys.converse("what can you help me with?", "I pass what you ask to Claude Code.");
    }
  };

describe("the sound check in setup", () => {
  it("hears the user answer Varys, then shows their first question, the answer and its timing", async () => {
    const varys = fakeVarys({ running: true, answers: ["Yes, loud and clear."], place: devices() });
    let trace = "09:00:01  timing of Claude's answer, from when the user stopped: sound +9.9s\n";
    const { prompter, shown } = scripted(
      [],
      asksAtOnce(varys, () => {
        trace +=
          "09:01:02  timing of Claude's answer, from when the user stopped: handed to Claude +0.4s, words +2.0s, sentence ready +2.1s, sound +2.5s\n";
      }),
    );
    const answered = await soundCheckStep(
      prompter,
      { client: varys.client, readTrace: async () => trace, timingWaitMs: 100 },
      options,
    );
    expect(answered).toBe(true);
    expect(varys.asked).toEqual(["Can you hear me, User One?"]);
    expect(shown).toEqual([
      "# Sound check",
      "Varys listens and speaks through Mac speakers and mic.",
      "The bar shows what Varys hears: low when you're quiet, jumping when you talk.",
      '♪ Varys: "Can you hear me, User One?"',
      "… Answer out loud",
      '✓ Varys heard you: "Yes, loud and clear."',
      'Now ask Varys something real. Say: "Hey Varys, what can you help me with?"',
      "… Say it out loud",
      '✓ Varys heard: "what can you help me with?"',
      '✓ Varys answered: "I pass what you ask to Claude Code."',
      "- From when you stopped talking: Claude had your words at 0.4 s, its answer began at 2.0 s and you heard it at 2.5 s.",
    ]);
  });

  it("offers another microphone when the user heard Varys but it heard nothing", async () => {
    const varys = fakeVarys({ running: true, answers: ["", "Yes."], place: devices() });
    // Heard Varys; then listen with the phone.
    const { prompter, shown } = scripted(
      ["microphone", { role: "microphone", id: "phone" }],
      asksAtOnce(varys),
    );
    await soundCheckStep(prompter, { client: varys.client }, options);
    expect(shown).toContain(
      "! No sound reached Varys from Mac speakers and mic: the bar stayed low.",
    );
    expect(shown).toContain("  Listen with Pixel");
    expect(varys.used).toEqual([{ role: "microphone", device: "phone" }]);
    expect(shown).toContain("✓ Varys uses Pixel now");
    expect(varys.asked).toHaveLength(2);
    expect(shown).toContain('✓ Varys heard you: "Yes."');
  });

  it("says when sound reached Varys but no words came of it", async () => {
    const varys = fakeVarys({ running: true, answers: ["", "Yes."], place: devices() });
    varys.update({ levels: [0.1, 0.7, 0.6] });
    const { prompter, shown } = scripted(["microphone", undefined], asksAtOnce(varys));
    await soundCheckStep(prompter, { client: varys.client }, options);
    expect(shown).toContain("! Varys heard sound but couldn't make out words.");
    expect(shown).toContain("  `varys doctor` checks what turns speech into words.");
    // Asked again, with the same microphone.
    expect(varys.used).toEqual([]);
    expect(varys.asked).toHaveLength(2);
  });

  it("offers another speaker when the user heard nothing", async () => {
    const varys = fakeVarys({ running: true, answers: ["", "Yes."], place: devices() });
    const { prompter, shown } = scripted(
      ["speaker", { role: "speaker", id: "cast-living-room" }],
      asksAtOnce(varys),
    );
    await soundCheckStep(prompter, { client: varys.client }, options);
    expect(shown).toContain("! No sound came from Mac speakers and mic.");
    expect(shown).toContain("  Speak through Living room speaker");
    expect(varys.used).toEqual([{ role: "speaker", device: "cast-living-room" }]);
    expect(shown).toContain('✓ Varys heard you: "Yes."');
  });

  it("only offers to ask again with no other device to try", async () => {
    const varys = fakeVarys({ running: true, answers: [""] });
    const { prompter, shown } = scripted(["speaker", skipped]);
    const answered = await soundCheckStep(prompter, { client: varys.client }, options);
    expect(answered).toBe(false);
    expect(shown.slice(-3)).toEqual([
      "  Check it's turned up.",
      "  Ask again",
      '- Skipped. Say "Hey Varys" whenever you\'re ready.',
    ]);
  });

  it("only says hi when what hears Varys's name didn't download", async () => {
    const varys = fakeVarys({ running: true });
    const { prompter, shown } = scripted([true]);
    const answered = await soundCheckStep(
      prompter,
      { client: varys.client },
      { ...options, hears: false },
    );
    expect(answered).toBe(false);
    expect(varys.said).toEqual(["Hi User One, I'm Varys."]);
    expect(varys.asked).toEqual([]);
    expect(shown).toContain("! Varys can't hear \"Hey Varys\" yet: what hears it didn't download.");
  });

  it("lets the user skip the first question", async () => {
    const varys = fakeVarys({ running: true, answers: ["Yes."] });
    const { prompter, shown } = scripted([]);
    prompter.wait = async (text, task) =>
      text === "Say it out loud" ? skipped : task(new AbortController().signal);
    const answered = await soundCheckStep(prompter, { client: varys.client }, options);
    expect(answered).toBe(false);
    expect(shown.at(-1)).toBe('- Ask Varys anything whenever you like: start with "Hey Varys".');
  });

  it("names both devices when Varys listens with one and speaks through another", async () => {
    const place = { ...devices(), using: { microphone: mac, speaker: livingRoom } };
    const varys = fakeVarys({ running: true, answers: ["Yes."], place });
    const { prompter, shown } = scripted([], asksAtOnce(varys));
    await soundCheckStep(prompter, { client: varys.client }, options);
    expect(shown).toContain(
      "Varys listens with Mac speakers and mic and speaks through Living room speaker.",
    );
  });

  it("offers the other devices first in Custom setup, until the user keeps them", async () => {
    const varys = fakeVarys({ running: true, answers: ["Yes."], place: devices() });
    const { prompter, shown } = scripted(
      [{ role: "speaker", id: "cast-living-room" }, undefined],
      asksAtOnce(varys),
    );
    await soundCheckStep(prompter, { client: varys.client }, { ...options, quick: false });
    expect(shown.slice(1, 9)).toEqual([
      "Varys listens and speaks through Mac speakers and mic.",
      "  Use these",
      "  Listen with Pixel",
      "  Speak through Pixel",
      "  Speak through Living room speaker",
      "✓ Varys uses Living room speaker now",
      "Varys listens with Mac speakers and mic and speaks through Living room speaker.",
      "  Use these",
    ]);
    expect(varys.used).toEqual([{ role: "speaker", device: "cast-living-room" }]);
    expect(varys.asked).toEqual(["Can you hear me, User One?"]);
  });

  it("does nothing without a microphone or a speaker", async () => {
    const varys = fakeVarys({ running: true });
    const { prompter, shown } = scripted([]);
    const answered = await soundCheckStep(
      prompter,
      { client: varys.client },
      { ...options, canListen: false, canSpeak: false },
    );
    expect(answered).toBe(false);
    expect(varys.said).toEqual([]);
    expect(shown.at(-1)).toContain("Varys needs a microphone and a speaker for this.");
  });
});

describe("how fast the answer came, in words", () => {
  it("names each step it has", () => {
    expect(describeTiming(new Map([["sound", 1.24]]))).toBe(
      "From when you stopped talking: you heard it at 1.2 s.",
    );
    expect(describeTiming(new Map([["sentence ready", 1]]))).toBeUndefined();
  });
});
