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

/** Each kind's question and every provider of that kind, in the order they are asked. */
const kinds = {
  speaking: { question: "How should Varys speak?", providers: textToSpeechProviders },
  hearing: { question: "How should Varys listen?", providers: speechToTextProviders },
} as const;

/** A service's key as settled in this step: kept where it was, or pasted now. */
type Settled = "kept" | { pasted: string };

/** What the step knows while it runs: config.json as it was, the download sizes, the keys settled. */
interface Context {
  p: Prompter;
  deps: HearingAndSpeakingDependencies;
  config: unknown;
  sizes: Map<string, number>;
  keys: Map<string, Settled>;
  /** Services the user went on without a key for, so Esc doesn't ask for one again. */
  declined: Set<string>;
}

/**
 * Asks how Varys speaks, then how it listens, each from every provider Varys has. A provider that
 * needs a key asks for it right after it is picked, checked as soon as it is pasted, and a key
 * given once serves every pick of that service. Whatever is skipped, Varys can still hear: a
 * service left without a key gives way to the one on this computer.
 */
export async function hearingAndSpeakingStep(
  p: Prompter,
  deps: HearingAndSpeakingDependencies,
  options: { step?: string; quick?: boolean } = {},
): Promise<Ears> {
  const config = await readConfigFile(deps.configPath);
  const now = current(config);
  const context: Context = {
    p,
    deps,
    config,
    sizes: await downloadSizes(deps.modelsDir),
    keys: new Map(),
    declined: new Set(),
  };
  p.heading("Voice", options.step);
  // Quick takes the pick without asking only when a service's key is there for it. Without one,
  // the choice is the user's to make: a paid service with a key, or a large free download.
  const quick =
    options.quick === true ? quickPick(now, (key) => hasKey(config, key, deps.env)) : undefined;
  let ears: Ears;
  if (quick !== undefined) {
    ears = quick;
    for (const service of services(ears)) {
      const instead = localInstead(ears, service);
      if ((await settleKey(context, service, `Use ${instead} instead`)) === "none") {
        ears = withoutService(p, ears, service);
      }
    }
  } else {
    const speaking = await choose(context, "speaking", now);
    const hearing = await choose(context, "hearing", now);
    ears = { hearing, speaking };
  }

  const keys: Record<string, string> = {};
  for (const [service, settled] of context.keys) {
    if (settled !== "kept") keys[service] = settled.pasted;
  }
  await saveVoicePick(
    deps.configPath,
    { speechToText: ears.hearing.name, textToSpeech: ears.speaking.name },
    keys,
  );
  p.done(said(ears));
  // Said only when Quick changed the pick, not when it kept what was set.
  if (quick !== undefined && !same(ears, now)) {
    p.note("To pick other voices, run `varys setup voice`.");
  }
  return ears;
}

/**
 * One kind, from every provider of that kind, with its key if it needs one. Esc at the key goes
 * back to the question; Esc at the question keeps what is set, or this computer's provider when
 * what is set has no key.
 */
async function choose<Kind extends keyof Ears>(
  context: Context,
  kind: Kind,
  now: Ears,
): Promise<Ears[Kind]> {
  const { question, providers } = kinds[kind] as {
    question: string;
    providers: readonly Ears[Kind][];
  };
  const local = providers.find(isLocal) ?? now[kind];
  let initial = now[kind];
  for (;;) {
    const choices: Choice<Ears[Kind]>[] = providers.map((provider) => ({
      value: provider,
      label: isLocal(provider) ? `${provider.title} (local)` : provider.title,
      detail: `${capitalized(provider.about)}. ${cost(context, provider)}.`,
    }));
    const answer = await context.p.select(
      question,
      choices,
      Math.max(0, providers.indexOf(initial)),
    );
    const provider = answer === skipped ? now[kind] : answer;
    if (provider.key === undefined) return provider;
    if (answer === skipped && context.declined.has(provider.key.service)) {
      context.p.note(`Varys uses ${local.title} on this computer.`);
      return local;
    }
    const settled = await settleKey(context, provider.key, `Choose another way to ${verb(kind)}`);
    if (settled !== "none") return provider;
    if (answer === skipped) {
      context.p.note(
        `No ${provider.key.title} key, so Varys uses ${local.title} on this computer. Run \`varys setup voice\` to add one later.`,
      );
      return local;
    }
    initial = local;
  }
}

const verb = (kind: keyof Ears) => (kind === "speaking" ? "speak" : "listen");

/** "Paid, uses your OpenAI key", "Paid, needs an OpenAI API key" or "Free, 132 MB download". */
function cost(context: Context, provider: Provider): string {
  const key = provider.key;
  if (key !== undefined) {
    const there = context.keys.has(key.service) || hasKey(context.config, key, context.deps.env);
    return there ? `Paid, uses your ${key.title} key` : `Paid, needs ${article(key.title)} API key`;
  }
  const bytes = context.sizes.get(provider.name) ?? 0;
  return bytes > 0 ? `Free, ${Math.round(bytes / 1e6)} MB download` : "Free, downloaded already";
}

const article = (word: string) => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;

/**
 * Quick setup's pick, without asking: what is picked now while every key it needs is there, else
 * the first service that both listens and speaks whose key is. Undefined when no service's key is
 * there, so the user picks: Quick never decides on its own between a paid service and a large
 * download.
 */
function quickPick(now: Ears, keyThere: (key: ProviderKey) => boolean): Ears | undefined {
  if (services(now).every(keyThere)) return now;
  for (const hearing of speechToTextProviders) {
    const key = hearing.key;
    if (key === undefined || !keyThere(key)) continue;
    const speaking = textToSpeechProviders.find((voice) => voice.key?.service === key.service);
    if (speaking !== undefined) return { hearing, speaking };
  }
  return undefined;
}

/** The services `ears` needs a key for, each once. */
function services(ears: Ears): ProviderKey[] {
  const found = new Map<string, ProviderKey>();
  for (const { key } of [ears.speaking, ears.hearing]) {
    if (key !== undefined) found.set(key.service, key);
  }
  return [...found.values()];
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

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A working key for `service`, settled once for the whole step: the one there when it works or
 * can't be checked, or the one pasted. "none" when the user goes on without one; `other` labels
 * the way out when a pasted key is turned down.
 */
async function settleKey(
  context: Context,
  service: ProviderKey,
  other: string,
): Promise<Settled | "none"> {
  const { p, keys } = context;
  if (keys.has(service.service)) {
    p.done(`Uses the same ${service.title} key`);
    return keys.get(service.service) as Settled;
  }
  const settled = await askKey(p, context.deps, service, other);
  if (settled === "none") context.declined.add(service.service);
  else keys.set(service.service, settled);
  return settled;
}

async function askKey(
  p: Prompter,
  deps: HearingAndSpeakingDependencies,
  service: ProviderKey,
  other: string,
): Promise<Settled | "none"> {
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
  p.say(`Paste your ${title} API key. Get one at ${service.page}. Esc goes back.`, "quiet");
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
      { value: "other", label: other },
    ]);
    if (next !== "again") return "none";
  }
}

/** What takes over from `service`'s providers, for "Use … instead". */
function localInstead(ears: Ears, service: ProviderKey): string {
  const swapped = swap(ears, service);
  const names = [
    ...(swapped.speaking === ears.speaking ? [] : [swapped.speaking.title]),
    ...(swapped.hearing === ears.hearing ? [] : [swapped.hearing.title]),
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

/** Without a key for `service`, Varys speaks and listens on this computer instead, and says so. */
function withoutService(p: Prompter, ears: Ears, service: ProviderKey): Ears {
  const swapped = swap(ears, service);
  p.note(
    `No ${service.title} key, so Varys uses ${localInstead(ears, service)}. Run \`varys setup voice\` to add one later.`,
  );
  return swapped;
}

/** "Varys speaks with ElevenLabs and listens with Parakeet on this computer". */
function said({ hearing, speaking }: Ears): string {
  if (isLocal(hearing) && isLocal(speaking)) {
    return "Varys speaks and listens on this computer, so nothing you say leaves it";
  }
  if (hearing.key !== undefined && hearing.key.service === speaking.key?.service) {
    return `Varys speaks and listens with ${hearing.title}`;
  }
  const where = (provider: Provider) =>
    isLocal(provider) ? `${provider.title} on this computer` : provider.title;
  return `Varys speaks with ${where(speaking)} and listens with ${where(hearing)}`;
}
