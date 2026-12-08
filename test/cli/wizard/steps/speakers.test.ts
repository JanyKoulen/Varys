import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Prompter, skipped } from "../../../../src/cli/wizard/prompts.js";
import { speakersStep } from "../../../../src/cli/wizard/steps/speakers.js";
import type { CastDevice } from "../../../../src/sensors/cast-discovery.js";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "varys-speakers-step-"));
  await writeFile(join(folder, "config.json"), JSON.stringify({ voice: {} }));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const mini: CastDevice = {
  name: "Hall speaker",
  address: "192.168.1.21",
  port: 8009,
  id: "aa11",
  model: "Google Home Mini",
};
const tv: CastDevice = {
  name: 'Living room 55" screen',
  address: "192.168.1.22",
  port: 8009,
  id: "bb22",
  model: "TV",
};

/**
 * Picks the choice with this label, ticks the speakers others use (those ticked already, unless
 * told), and keeps what the step shows.
 */
function prompter(pick?: string, sharedOnes?: string[]) {
  const shown: string[] = [];
  const asked: string[] = [];
  const p = {
    paint: (text: string) => text,
    done: (text: string) => shown.push(`✓ ${text}`),
    note: (text: string) => shown.push(`- ${text}`),
    select: async (question: string, choices: { label: string; value: unknown }[]) => {
      asked.push(`${question} ${choices.map((choice) => choice.label).join(" / ")}`);
      return pick === undefined ? skipped : choices.find((choice) => choice.label === pick)?.value;
    },
    multiSelect: async (
      question: string,
      choices: { label: string; value: unknown }[],
      ticked: unknown[],
    ) => {
      const labels = choices.map((choice) =>
        ticked.includes(choice.value) ? `[x] ${choice.label}` : choice.label,
      );
      asked.push(`${question} ${labels.join(" / ")}`);
      if (sharedOnes === undefined) return ticked;
      return choices
        .filter((choice) => sharedOnes.includes(choice.label))
        .map(({ value }) => value);
    },
    wait: async (_text: string, task: (signal: AbortSignal) => Promise<unknown>) =>
      task(new AbortController().signal),
  } as unknown as Prompter;
  return { p, shown, asked };
}

async function step(devices: CastDevice[], pick?: string, ask = true, sharedOnes?: string[]) {
  const prompts = prompter(pick, sharedOnes);
  await speakersStep(
    prompts.p,
    {
      configPath: join(folder, "config.json"),
      knownFile: join(folder, "known-devices.json"),
      find: async () => devices,
    },
    { ask },
  );
  return prompts;
}

const config = async () => JSON.parse(await readFile(join(folder, "config.json"), "utf8"));
const known = async () =>
  JSON.parse(await readFile(join(folder, "known-devices.json"), "utf8")).devices;

describe("speakers on the Wi-Fi in setup", () => {
  it("shows what it found, by model, and talks through the one picked", async () => {
    const { shown, asked } = await step([mini, tv], "Hall speaker (Google Home Mini)");
    expect(shown[0]).toBe(
      '✓ On your Wi-Fi: Hall speaker (Google Home Mini) and Living room 55" screen (TV)',
    );
    expect(asked).toEqual([
      "Which of these do others in your home use too? Varys talks there only when you're beside it or ask. Hall speaker (Google Home Mini) / [x] Living room 55\" screen (TV)",
      "Where should Varys talk to you? This computer / Hall speaker (Google Home Mini)",
    ]);
    expect(await config()).toMatchObject({
      places: { home: { speaker: "cast-aa11" } },
      sharedSpeakers: ["cast-bb22"],
      personalSpeakers: ["cast-aa11"],
    });
    expect(shown).toContain('✓ Shared: Living room 55" screen');
    expect(shown).toContain("✓ Varys talks through Hall speaker");
  });

  it("keeps a TV in the user's room as theirs, and asks nothing more when every speaker is shared", async () => {
    const theirs = await step([mini, tv], 'Living room 55" screen (TV)', true, []);
    expect(theirs.asked[1]).toBe(
      'Where should Varys talk to you? This computer / Hall speaker (Google Home Mini) / Living room 55" screen (TV)',
    );
    expect(await config()).toMatchObject({
      places: { home: { speaker: "cast-bb22" } },
      personalSpeakers: ["cast-aa11", "cast-bb22"],
    });
    expect((await config()).sharedSpeakers).toBeUndefined();
    const all = await step([mini, tv], undefined, true, [
      "Hall speaker (Google Home Mini)",
      'Living room 55" screen (TV)',
    ]);
    expect(all.asked).toHaveLength(1);
    expect((await config()).sharedSpeakers).toEqual(["cast-aa11", "cast-bb22"]);
  });

  it("takes every speaker found as the home's, so none is offered later as new", async () => {
    await step([mini, tv], "This computer");
    expect(Object.keys(await known())).toEqual(["cast-aa11", "cast-bb22"]);
    expect((await known())["cast-bb22"]).toMatchObject({ home: true });
    expect((await config()).places).toBeUndefined();
  });

  it("asks nothing when it found nothing, or when the setup keeps everything", async () => {
    const none = await step([]);
    expect(none.asked).toEqual([]);
    expect(none.shown).toEqual([]);
    const kept = await step([mini], undefined, false);
    expect(kept.asked).toEqual([]);
    expect(Object.keys(await known())).toEqual(["cast-aa11"]);
  });
});
