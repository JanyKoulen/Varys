import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { AgentReply } from "../core/providers.js";
import { createCodexAgent } from "./codex.js";
import type { CodexOptions } from "./codex-args.js";

// Which models the signed-in account may use in Codex, from its own model catalog
// (`codex debug models`), which asks the account and costs no tokens, and the copy of it Codex
// keeps in models_cache.json. Codex falls back to the catalog it ships with when it can't reach
// the account (signed out, offline, another provider), and that list says nothing about what the
// account may use.

/** Runs `codex` with the given arguments. */
export type RunCodex = (args: string[]) => Promise<{ code: number | null; stdout: string }>;

const catalogSchema = z.looseObject({
  models: z.array(
    z.looseObject({
      slug: z.string(),
      visibility: z.string().optional(),
      /** Lower comes first: Codex's own order, whose first listed model is its default. */
      priority: z.number().optional(),
      /** The oldest Codex that can run it, e.g. "0.175.0". */
      minimal_client_version: z.string().nullish(),
    }),
  ),
});

/** A model in Codex's catalog, as far as Varys reads it. */
export type CodexModel = z.infer<typeof catalogSchema>["models"][number];

function readCatalog(text: string): CodexModel[] | undefined {
  try {
    const parsed = catalogSchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.models.length > 0 ? parsed.data.models : undefined;
  } catch {
    return undefined;
  }
}

const slugs = (catalog: readonly CodexModel[]) =>
  [...new Set(catalog.map((entry) => entry.slug))].sort().join("\n");

/**
 * The models the signed-in account offers in Codex; undefined when Codex couldn't say, e.g. when
 * its catalog is only the one it ships with. `cache` is Codex's models_cache.json, which Codex
 * writes only from the account's own catalog: it tells when that catalog is the same as the one
 * Codex ships with.
 */
export async function accountCodexModels(
  run: RunCodex,
  cache?: string,
): Promise<CodexModel[] | undefined> {
  // Also refreshes models_cache.json when it is out of date.
  const listed = await run(["debug", "models"]);
  const account = listed.code === 0 ? readCatalog(listed.stdout) : undefined;
  if (account !== undefined) {
    const bundled = await run(["debug", "models", "--bundled"]);
    const shipped = bundled.code === 0 ? readCatalog(bundled.stdout) : undefined;
    if (shipped !== undefined && slugs(shipped) !== slugs(account)) return account;
  }
  if (cache === undefined) return undefined;
  return readCatalog(await readFile(cache, "utf8").catch(() => ""));
}

const order = (entry: CodexModel) => entry.priority ?? Number.MAX_SAFE_INTEGER;

/** The models Codex lists for picking, in its own order: hidden ones are left out. */
function listedInOrder(models: readonly CodexModel[]): CodexModel[] {
  return models
    .filter((entry) => entry.visibility === undefined || entry.visibility === "list")
    .sort((a, b) => order(a) - order(b));
}

/** The version `codex --version` prints, e.g. "0.175.0" from "codex-cli 0.175.0". */
export function codexVersionIn(text: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1];
}

/** Whether version `a` comes after `b`, by their numbers; a suffix such as -alpha is left out. */
function newer(a: string, b: string): boolean {
  const numbers = (version: string) => (version.split("-")[0] ?? "").split(".").map(Number);
  const [left, right] = [numbers(a), numbers(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/**
 * The Codex version a model needs, when it is newer than `version`, the one installed;
 * undefined when that one can run it, or either version is unknown.
 */
export function codexVersionNeeded(entry: CodexModel, version: string | undefined) {
  const needs = entry.minimal_client_version ?? undefined;
  return needs !== undefined && version !== undefined && newer(needs, version) ? needs : undefined;
}

// Codex or the service saying the installed Codex is too old for what was asked.
const outdated =
  /\b(?:upgrade|update) (?:codex|to (?:a newer|the latest)(?: version)?)\b|\brequires? a newer version\b|\bnewer version of codex\b/i;

/** Whether an error says the installed Codex must be updated. */
export function saysCodexIsOutdated(text: string): boolean {
  return outdated.test(text);
}

/** What Codex said of a model: offered, or not, with the models it lists instead. */
export type CodexModelCheck =
  /** `needs` is the newer Codex version the model needs, when the one installed is older. */
  { offered: true; needs?: string } | { offered: false; instead: string[] };

/**
 * Whether the signed-in account can use `model` in Codex, and whether `version`, the Codex
 * installed, can run it; undefined when Codex couldn't say. `cache` is Codex's
 * models_cache.json.
 */
export async function checkCodexModel(
  model: string,
  run: RunCodex,
  cache?: string,
  version?: string,
): Promise<CodexModelCheck | undefined> {
  const account = await accountCodexModels(run, cache);
  if (account === undefined) return undefined;
  const entry = account.find((one) => one.slug === model);
  if (entry !== undefined) {
    const needs = codexVersionNeeded(entry, version);
    return needs === undefined ? { offered: true } : { offered: true, needs };
  }
  return { offered: false, instead: listedInOrder(account).map((one) => one.slug) };
}

/**
 * The model to run Codex on in place of one the account refused: the first Codex lists for the
 * account, in its own order, other than the refused one, that `version`, the Codex installed,
 * can run. Undefined when it lists none.
 */
export function pickCodexModel(
  models: readonly CodexModel[],
  refused: string | undefined,
  version?: string,
): string | undefined {
  return listedInOrder(models).find(
    (entry) => entry.slug !== refused && codexVersionNeeded(entry, version) === undefined,
  )?.slug;
}

// The service naming the model it turned down: "The model `x` does not exist or you do not have
// access to it." and "The 'x' model is not supported when using Codex with a ChatGPT account."
const namedModel = /\bmodel [`'"]([^`'"\s]+)[`'"]|[`'"]([^`'"\s]+)[`'"] model\b/i;

/** The model a refusal names, if it names one. */
export function refusedModelIn(text: string): string | undefined {
  const match = namedModel.exec(text);
  return match?.[1] ?? match?.[2];
}

/** How long a test turn may take before Varys stops waiting for it. */
const testTurnMs = 60_000;

/**
 * One short Codex turn that changes nothing (read-only, no web, asking nothing, not kept), to
 * learn whether Codex answers on `options.model`, or on its own pick when that is unset. The
 * reply's error says why not: "model" when the account refused the model.
 */
export function tryCodexTurn(options: CodexOptions): Promise<AgentReply> {
  return createCodexAgent(options).run({
    runId: "varys-setup-check",
    prompt: "Varys is checking that you answer. Reply with the single word ok.",
    tools: [],
    persist: false,
    timeoutMs: testTurnMs,
  });
}
