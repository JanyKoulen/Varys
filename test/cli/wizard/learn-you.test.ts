import { describe, expect, it } from "vitest";
import { anyoneCanAnswer, learnYou } from "../../../src/cli/wizard/learn-you.js";
import { type Prompter, skipped } from "../../../src/cli/wizard/prompts.js";
import type { ViewState } from "../../../src/control/control-protocol.js";
import type { LessonResult, LessonUpdate } from "../../../src/senses/lessons.js";

type Learn = (
  what: "voice" | "face",
  onUpdate: (update: LessonUpdate) => void,
  signal?: AbortSignal,
) => Promise<LessonResult>;

/** A running Varys whose lessons go as `learn` says. */
function fakeVarys(learn: Learn, running = true, devices = { microphone: true, camera: true }) {
  const places = [
    {
      devices: {
        microphone: { on: devices.microphone },
        camera: { on: devices.camera },
      },
    },
  ];
  const asked: string[] = [];
  const client = {
    sensors: async () => {
      if (!running) throw new Error("Varys isn't running.");
      return [];
    },
    watch: (onState: (state: ViewState) => void, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve());
        if (signal.aborted) resolve();
        onState({ levels: [0.3], places } as unknown as ViewState);
      }),
    learn: async (
      request: { what: "voice" | "face" },
      onUpdate?: (update: LessonUpdate) => void,
      signal?: AbortSignal,
    ) => {
      asked.push(request.what);
      return learn(request.what, onUpdate ?? (() => {}), signal);
    },
  };
  return { client, asked };
}

/** Keeps what the step shows; `wait` gives up with Esc for the waits `skip` names. */
function prompter(skip: string[] = []) {
  const shown: string[] = [];
  const live: string[] = [];
  const p: Prompter = {
    paint: (text) => text,
    say: (text) => shown.push(text),
    done: (text) => shown.push(`✓ ${text}`),
    problem: (text, fix) => shown.push(`! ${text}${fix === undefined ? "" : ` / ${fix}`}`),
    note: (text) => shown.push(`- ${text}`),
    intro: (text) => shown.push(`┌ ${text}`),
    outro: (text) => shown.push(`└ ${text}`),
    heading: (text, step) => shown.push(`# ${text} (${step})`),
    select: async () => skipped,
    multiSelect: async () => skipped,
    toggles: async () => {},
    secret: async () => skipped,
    text: async () => skipped,
    enter: async () => false,
    wait: async (text, task, draw) => {
      shown.push(`… ${text}`);
      if (skip.includes(text)) {
        const stop = new AbortController();
        const pending = task(stop.signal);
        await new Promise((resolve) => setTimeout(resolve, 0));
        stop.abort();
        await pending;
        return skipped;
      }
      const result = await task(new AbortController().signal);
      if (draw !== undefined) live.push(draw());
      return result;
    },
    progress: () => ({ update: () => {}, end: () => {} }),
    close: () => {},
  };
  return { p, shown, live };
}

const learned = (what: "voice" | "face", samples: number): LessonResult => ({
  what,
  learned: true,
  samples,
  needed: samples,
  text: `Varys knows your ${what} now.`,
});

describe("teaching Varys your voice and face at the end of setup", () => {
  it("learns the voice and then the face, showing what to do and how far it got", async () => {
    const varys = fakeVarys(async (what, onUpdate) => {
      const needed = what === "voice" ? 3 : 5;
      onUpdate({ what, samples: 0, needed, started: true });
      onUpdate({ what, samples: 2, needed, started: true, note: `Heard 2 of ${needed}.` });
      return learned(what, needed);
    });
    const { p, shown, live } = prompter();
    await learnYou(p, varys.client, { step: "step 7 of 7" });
    expect(varys.asked).toEqual(["voice", "face"]);
    expect(shown[0]).toBe("# Teach Varys your voice and face (step 7 of 7)");
    expect(shown).toContain('  "Hey Varys, what\'s the weather like this afternoon?"');
    expect(shown).toContain(
      "Look at the camera for a few seconds: alone in view, close, and head on.",
    );
    expect(shown).toContain("✓ Varys knows your voice now.");
    expect(shown).toContain("✓ Varys knows your face now.");
    // The live line: samples as dots, the last note, and the microphone while it listens.
    expect(live[0]).toMatch(/^●●○ {2}Heard 2 of 3\. {2}mic █+░+$/);
    expect(live[1]).toBe("●●○○○  Heard 2 of 5.");
  });

  it("says how to try again when a lesson doesn't work, is skipped or fails", async () => {
    const varys = fakeVarys(async (what) => {
      if (what === "face") throw new Error("No camera is on, so Varys can't learn your face.");
      return { what, learned: false, samples: 1, needed: 3, text: "Didn't learn your voice." };
    });
    const { p, shown } = prompter();
    await learnYou(p, varys.client, { step: "step 7 of 7" });
    expect(shown).toContain(
      "! Didn't learn your voice. / `varys learn voice` tries again any time.",
    );
    expect(shown).toContain(
      "! No camera is on, so Varys can't learn your face. / `varys learn face` tries again any time.",
    );

    const stopped: string[] = [];
    const skipping = fakeVarys((what, onUpdate, signal) => {
      if (what === "face") return Promise.resolve(learned("face", 5));
      onUpdate({ what, samples: 0, needed: 3, started: true });
      return new Promise<LessonResult>((_resolve, reject) =>
        signal?.addEventListener("abort", () => {
          stopped.push(what);
          reject(new Error("Stopped."));
        }),
      );
    });
    const esc = prompter(["Varys is listening"]);
    await learnYou(esc.p, skipping.client, { step: "step 7 of 7" });
    // Esc stops the lesson itself, not just the wait.
    expect(stopped).toEqual(["voice"]);
    expect(esc.shown).toContain("- Skipped. `varys learn voice` tries again any time.");
    expect(esc.shown).toContain("✓ Varys knows your face now.");
  });

  it("leaves a lesson for later, without asking, when its microphone or camera is off", async () => {
    const noCamera = fakeVarys(async (what) => learned(what, 3), true, {
      microphone: true,
      camera: false,
    });
    const { p, shown } = prompter();
    await learnYou(p, noCamera.client, { step: "step 7 of 7" });
    expect(noCamera.asked).toEqual(["voice"]);
    expect(shown).toContain(
      "- Your face: later, once a camera is on. `varys learn face` does it then.",
    );
    expect(shown.some((line) => line.startsWith("Look at the camera"))).toBe(false);
    expect(shown.some((line) => line.startsWith("!"))).toBe(false);

    const neither = fakeVarys(async (what) => learned(what, 3), true, {
      microphone: false,
      camera: false,
    });
    const none = prompter();
    await learnYou(none.p, neither.client, { step: "step 7 of 7" });
    expect(neither.asked).toEqual([]);
    expect(none.shown).toEqual([
      "# Teach Varys your voice and face (step 7 of 7)",
      "- Varys learns your voice and face once a microphone and camera are on: `varys learn` does it then.",
      `- ${anyoneCanAnswer}`,
    ]);
  });

  it("leaves it for later when Varys isn't running", async () => {
    const varys = fakeVarys(async (what) => learned(what, 3), false);
    const { p, shown } = prompter();
    await learnYou(p, varys.client, { step: "step 7 of 7" });
    expect(varys.asked).toEqual([]);
    expect(shown).toContain("- Varys isn't running. Once it is, `varys learn` does this step.");
    expect(shown).toContain(`- ${anyoneCanAnswer}`);
  });

  it("says anyone nearby can answer Varys only while it doesn't know the voice", async () => {
    const learns = fakeVarys(async (what) => learned(what, 3));
    const both = prompter();
    await learnYou(both.p, learns.client, { step: "step 7 of 7" });
    expect(both.shown).not.toContain(`- ${anyoneCanAnswer}`);
    // What it's for comes first, approvals included.
    expect(both.shown.some((line) => line.includes("only you can answer"))).toBe(true);

    const skipping = fakeVarys((what, _onUpdate, signal) =>
      what === "face"
        ? Promise.resolve(learned("face", 5))
        : new Promise<LessonResult>((_resolve, reject) =>
            signal?.addEventListener("abort", () => reject(new Error("Stopped."))),
          ),
    );
    const esc = prompter(["Varys is listening"]);
    await learnYou(esc.p, skipping.client, { step: "step 7 of 7" });
    // Said once, at the end, after the face.
    expect(esc.shown.at(-1)).toBe(`- ${anyoneCanAnswer}`);
    expect(esc.shown.filter((line) => line === `- ${anyoneCanAnswer}`)).toHaveLength(1);
  });

  it("keeps a voice and face Varys knows already, without a lesson", async () => {
    const varys = fakeVarys(async (what) => learned(what, 3));
    const { p, shown } = prompter();
    await learnYou(p, varys.client, { step: "step 7 of 7", known: { voice: true, face: true } });
    expect(varys.asked).toEqual([]);
    expect(shown).toEqual([
      "# Teach Varys your voice and face (step 7 of 7)",
      "✓ Varys knows your voice already. `varys learn voice` teaches it again.",
      "✓ Varys knows your face already. `varys learn face` teaches it again.",
    ]);

    // Only the face is new: the voice stays, and nothing warns about it.
    const faceOnly = fakeVarys(async (what) => learned(what, 5));
    const one = prompter();
    await learnYou(one.p, faceOnly.client, { step: "step 7 of 7", known: { voice: true } });
    expect(faceOnly.asked).toEqual(["face"]);
    expect(one.shown).toContain(
      "✓ Varys knows your voice already. `varys learn voice` teaches it again.",
    );
    expect(one.shown).not.toContain(`- ${anyoneCanAnswer}`);

    // The voice is known and the camera is off: nothing to learn now, said once.
    const noCamera = fakeVarys(async (what) => learned(what, 3), true, {
      microphone: true,
      camera: false,
    });
    const later = prompter();
    await learnYou(later.p, noCamera.client, { step: "step 7 of 7", known: { voice: true } });
    expect(noCamera.asked).toEqual([]);
    expect(later.shown).toEqual([
      "# Teach Varys your voice and face (step 7 of 7)",
      "✓ Varys knows your voice already. `varys learn voice` teaches it again.",
      "- Varys learns your face once a camera is on: `varys learn face` does it then.",
    ]);
  });
});
