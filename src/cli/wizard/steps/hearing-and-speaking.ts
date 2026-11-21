import { isModelInstalled } from "../../../core/model-store.js";
import { readConfigFile, saveVoicePick } from "../../../setup/config.js";
import type { KeyCheck } from "../../../setup/key-check.js";
import { isPlaceholderKey } from "../../../setup/openai-key.js";
import { describeServiceKeySource, readServiceKey } from "../../../setup/service-key.js";
import { pickedProviders } from "../../../voice/config.js";
import { isLocal, type ProviderKey } from "../../../voice/provider.js";
import type { SpeechToTextProvider } from "../../../voice/speech-to-text/provider.js";
import { speechToTextProviders } from "../../../voice/speech-to-text/providers.js";
import type { TextToSpeechProvider } from "../../../voice/text-to-speech/provider.js";
import { textToSpeechProviders } from "../../../voice/text-to-speech/providers.js";
import { type Choice, type Prompter, skipped } from "../prompts.js";

export interface HearingAndSpeakingDependencies {
  /** config.json */
  configPath: string;
  /** Where local models are kept, to tell what is downloaded already. */
  modelsDir: string;
  env: NodeJS.ProcessEnv;
  checkKey(service: ProviderKey, key: string): Promise<KeyCheck>;
}

/** How Varys hears and how it speaks. */
export interface Ears {
  hearing: SpeechToTextProvider;
  speaking: TextToSpeechProvider;
}

type Provider = SpeechToTextProvider | TextToSpeechProvider;

/** Every provider of each kind. */
const kinds = {
  hearing: speechToTextProviders,
  speaking: textToSpeechProviders,
} as const;

/** One question answers both: everything with one service's key, or everything on this computer. */
interface Pair extends Ears {
  label: string;
  detail: string;
}

const mixAndMatch = "mix";

/**
 * Asks how Varys hears the user and how it speaks: a pair that goes together, or each on its
 * own, from the providers Varys has. Then makes sure each service picked has a working key,
 * checked as soon as it is pasted. Whatever is skipped, Varys can still hear: a service left
 * without a key gives way to the one on this computer.
 */
export async function hearingAndSpeakingStep(
  p: Prompter,
  deps: HearingAndSpeakingDependencies,
  options: { step?: string; quick?: boolean } = {},
): Promise<Ears> {
  const config = await readConfigFile(deps.configPath);
  const now = current(config);
  const sizes = await downloadSizes(deps.modelsDir);
  const pairs = quickPairs(sizes);
  let ears: Ears = now;
  // Quick takes the pick without asking only when a service's key is there for it. Without one,
  // the choice is the user's to make: a paid service with a key, or a large free download.
  const quick =
    options.quick === true
      ? quickPick(pairs, now, (key) => hasKey(config, key, deps.env))
      : undefined;
  if (quick !== undefined) {
    p.heading("Hearing and speaking", options.step);
    ears = quick;
  } else {
    p.heading("How should Varys hear you and speak?", options.step);
    const at = pairs.findIndex((pair) => same(pair, now));
    const choice = await p.select<Pair | typeof mixAndMatch>(
      "",
      [
        ...pairs.map((pair) => ({ value: pair, label: pair.label, detail: pair.detail })),
        {
          value: mixAndMatch,
          label: "Mix and match",
          detail: mixDetail(pairs),
        },
      ],
      at === -1 ? pairs.length : at,
    );
    if (choice === mixAndMatch) {
      ears = {
        hearing:
          (await pick(p, "How should Varys hear you?", "hearing", now, sizes)) ?? now.hearing,
        speaking:
          (await pick(p, "How should Varys speak to you?", "speaking", now, sizes)) ?? now.speaking,
      };
    } else if (choice !== skipped) {
      ears = { hearing: choice.hearing, speaking: choice.speaking };
    }
  }

  // One key for each service picked, asked once even when it both hears and speaks.
  const keys: Record<string, string> = {};
  const services = new Map<string, ProviderKey>();
  for (const provider of [ears.hearing, ears.speaking]) {
    if (provider.key !== undefined) services.set(provider.key.service, provider.key);
  }
  for (const service of services.values()) {
    const answer = await askKey(p, deps, service, ears);
    if (answer === "none") ears = withoutService(p, ears, service);
    else if (answer !== "kept") keys[service.service] = answer.pasted;
  }

  await saveVoicePick(
    deps.configPath,
    { speechToText: ears.hearing.name, textToSpeech: ears.speaking.name },
    keys,
  );
  p.done(said(ears));
  // Said only when Quick changed the pick, not when it kept what was set.
  if (quick !== undefined && !same(ears, now)) p.note("Custom setup offers other voices.");
  return ears;
}

/**
 * Quick setup's pick, without asking: what is picked now while every key it needs is there, else
 * the first pair of a service whose key is. Undefined when no service's key is there, so the user
 * picks: Quick never decides on its own between a paid service and a large download.
 */
function quickPick(
  pairs: readonly Pair[],
  now: Ears,
  keyThere: (key: ProviderKey) => boolean,
): Ears | undefined {
  const ready = (ears: Ears) =>
    [ears.hearing, ears.speaking].every(({ key }) => key === undefined || keyThere(key));
  if (ready(now)) return now;
  const pair = pairs.find((pair) => pair.hearing.key !== undefined && ready(pair));
  return pair === undefined ? undefined : { hearing: pair.hearing, speaking: pair.speaking };
}

/** "pick how it hears you and how it speaks on their own (ElevenLabs too)". */
function mixDetail(pairs: readonly Pair[]): string {
  const paired = new Set(pairs.flatMap((pair) => [pair.hearing, pair.speaking]));
  const others = [...speechToTextProviders, ...textToSpeechProviders]
    .filter((provider) => !paired.has(provider) && provider.key !== undefined)
    .map((provider) => provider.title);
  const also = others.length > 0 ? ` (${others.join(", ")} too)` : "";
  return `pick how it hears you and how it speaks on their own${also}`;
}

/** A real key for `key`'s service in config.json or the environment, not a placeholder. */
function hasKey(config: unknown, key: ProviderKey, env: NodeJS.ProcessEnv): boolean {
  const found = readServiceKey(config, key, env);
  return found !== undefined && !isPlaceholderKey(found.value);
}

/** What config.json picks now, or the defaults. */
function current(config: unknown): Ears {
  const picked = pickedProviders(config);
  return {
    hearing: picked.speechToText ?? (speechToTextProviders[0] as SpeechToTextProvider),
    speaking: picked.textToSpeech ?? (textToSpeechProviders[0] as TextToSpeechProvider),
  };
}

const same = (a: Ears, b: Ears) => a.hearing === b.hearing && a.speaking === b.speaking;

/** Bytes still to download for each local provider, by name: 0 once it is there. */
async function downloadSizes(modelsDir: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (const provider of [...speechToTextProviders, ...textToSpeechProviders]) {
    let bytes = 0;
    for (const model of provider.models ?? []) {
      if (!(await isModelInstalled(modelsDir, model))) bytes += model.size;
    }
    sizes.set(provider.name, bytes);
  }
  return sizes;
}

/** "a 487 MB download", or that it's there already. */
function download(bytes: number): string {
  return bytes > 0 ? `a ${Math.round(bytes / 1e6)} MB download` : "downloaded already";
}

/**
 * The pairs that go together, from the providers Varys has: one for each service that both hears
 * and speaks, with one key, and one for this computer, free and private.
 */
function quickPairs(sizes: Map<string, number>): Pair[] {
  const pairs: Pair[] = [];
  for (const hearing of speechToTextProviders) {
    const key = hearing.key;
    if (key === undefined) continue;
    const speaking = textToSpeechProviders.find((voice) => voice.key?.service === key.service);
    if (speaking === undefined || pairs.some((pair) => pair.hearing.key === key)) continue;
    pairs.push({
      hearing,
      speaking,
      label: `${key.title} for both`,
      detail: `natural and quick. Paid per use with your ${key.title} key.`,
    });
  }
  const hearing = speechToTextProviders.find(isLocal);
  const speaking = textToSpeechProviders.find(isLocal);
  if (hearing !== undefined && speaking !== undefined) {
    const size = (sizes.get(hearing.name) ?? 0) + (sizes.get(speaking.name) ?? 0);
    pairs.push({
      hearing,
      speaking,
      label: "This computer for both",
      detail: `free and private, a little slower. ${capitalized(download(size))}.`,
    });
  }
  return pairs;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One kind on its own, from every provider of that kind. */
async function pick<Kind extends keyof Ears>(
  p: Prompter,
  question: string,
  kind: Kind,
  now: Ears,
  sizes: Map<string, number>,
): Promise<Ears[Kind] | undefined> {
  const providers = kinds[kind] as readonly Ears[Kind][];
  const choices: Choice<Ears[Kind]>[] = providers.map((provider) => ({
    value: provider,
    label: provider.title,
    detail: `${provider.about}. ${cost(provider, sizes)}.`,
  }));
  const answer = await p.select(question, choices, Math.max(0, providers.indexOf(now[kind])));
  return answer === skipped ? undefined : answer;
}

function cost(provider: Provider, sizes: Map<string, number>): string {
  if (provider.key !== undefined) return `Paid per use, your ${provider.key.title} key`;
  return `Free, on this computer, ${download(sizes.get(provider.name) ?? 0)}`;
}

/**
 * A working key for `service`: "kept" when the one there works or can't be checked, the one
 * pasted, or "none" when the user goes on without one.
 */
async function askKey(
  p: Prompter,
  deps: HearingAndSpeakingDependencies,
  service: ProviderKey,
  ears: Ears,
): Promise<"kept" | "none" | { pasted: string }> {
  const { title } = service;
  const found = readServiceKey(await readConfigFile(deps.configPath), service, deps.env);
  if (found !== undefined) {
    const where = describeServiceKeySource(service, found.source);
    if (isPlaceholderKey(found.value)) {
      p.problem(`The ${title} key in ${where} is a placeholder, not a real key.`);
    } else {
      const check = await deps.checkKey(service, found.value);
      if (check.ok) {
        p.done(`Your ${title} key works (from ${where})`);
        return "kept";
      }
      if (!check.rejected) {
        p.note(`Couldn't reach ${title} to check your key (${check.detail}); keeping it.`);
        return "kept";
      }
      p.problem(`${title} turned down the key in ${where}.`);
    }
  }
  const instead = localInstead(ears, service);
  p.say(`Get your ${title} key at ${service.page} and paste it here. No key? Press Esc.`, "quiet");
  for (;;) {
    const key = await p.secret(`${title} key (hidden):`);
    if (key === skipped) return "none";
    const check = await deps.checkKey(service, key);
    if (check.ok) {
      p.done("Key works. Saved in config.json, which only you can read");
      return { pasted: key };
    }
    if (!check.rejected) {
      p.note(`Couldn't reach ${title} to check it (${check.detail}); saved it anyway.`);
      return { pasted: key };
    }
    p.problem(`${title} turned that key down (${check.detail}).`);
    const next = await p.select("", [
      { value: "again", label: "Try another key" },
      { value: "instead", label: `Use ${instead} instead` },
    ]);
    if (next !== "again") return "none";
  }
}

/** What takes over from `service`'s providers, for "Use … instead". */
function localInstead(ears: Ears, service: ProviderKey): string {
  const swapped = swap(ears, service);
  const names = [
    ...(swapped.hearing === ears.hearing ? [] : [swapped.hearing.title]),
    ...(swapped.speaking === ears.speaking ? [] : [swapped.speaking.title]),
  ];
  return `${names.join(" and ")} on this computer`;
}

/** `ears` with what needs `service` swapped for the first provider of its kind on this computer. */
function swap(ears: Ears, service: ProviderKey): Ears {
  const local = <T extends Provider>(provider: T, list: readonly T[]): T =>
    provider.key?.service === service.service ? (list.find(isLocal) ?? provider) : provider;
  return {
    hearing: local(ears.hearing, speechToTextProviders),
    speaking: local(ears.speaking, textToSpeechProviders),
  };
}

/** Without a key for `service`, Varys hears and speaks on this computer instead, and says so. */
function withoutService(p: Prompter, ears: Ears, service: ProviderKey): Ears {
  const swapped = swap(ears, service);
  p.note(
    `No ${service.title} key, so Varys uses ${localInstead(ears, service)}. Run \`varys setup\` again to add one later.`,
  );
  return swapped;
}

/** "Varys hears you with Parakeet, on this computer, and speaks with ElevenLabs". */
function said({ hearing, speaking }: Ears): string {
  if (isLocal(hearing) && isLocal(speaking)) {
    return "Varys hears you and speaks on this computer: nothing you say leaves it";
  }
  const where = (provider: Provider) =>
    isLocal(provider) ? `${provider.title}, on this computer,` : provider.title;
  if (hearing.key !== undefined && hearing.key === speaking.key) {
    return `Varys hears you and speaks with ${hearing.title}`;
  }
  return `Varys hears you with ${where(hearing)} and speaks with ${where(speaking).replace(/,$/, "")}`;
}
