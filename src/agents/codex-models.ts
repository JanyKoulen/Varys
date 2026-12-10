import { z } from "zod";

// Whether Codex offers a model, from its own model catalog (`codex debug models`), which asks
// the signed-in account and costs no tokens. Codex falls back to the catalog it ships with when
// it can't reach the account (signed out, offline, another provider), and that list says
// nothing about what the account may use.

/** Runs `codex` with the given arguments. */
export type RunCodex = (args: string[]) => Promise<{ code: number | null; stdout: string }>;

const catalogSchema = z.looseObject({
  models: z.array(z.looseObject({ slug: z.string(), visibility: z.string().optional() })),
});

type Catalog = z.infer<typeof catalogSchema>["models"];

function readCatalog(result: { code: number | null; stdout: string }): Catalog | undefined {
  if (result.code !== 0) return undefined;
  try {
    const parsed = catalogSchema.safeParse(JSON.parse(result.stdout));
    return parsed.success ? parsed.data.models : undefined;
  } catch {
    return undefined;
  }
}

/** What Codex said of a model: offered, or not, with the models it lists instead. */
export type CodexModelCheck = { offered: true } | { offered: false; instead: string[] };

/**
 * Whether the signed-in account can use `model` in Codex; undefined when Codex couldn't say,
 * e.g. when its catalog is only the one it ships with.
 */
export async function checkCodexModel(
  model: string,
  run: RunCodex,
): Promise<CodexModelCheck | undefined> {
  const account = readCatalog(await run(["debug", "models"]));
  if (account === undefined) return undefined;
  if (account.some((entry) => entry.slug === model)) return { offered: true };
  const shipped = readCatalog(await run(["debug", "models", "--bundled"]));
  const slugs = (catalog: Catalog) => [...new Set(catalog.map((entry) => entry.slug))].sort();
  if (shipped === undefined || slugs(shipped).join("\n") === slugs(account).join("\n")) {
    return undefined;
  }
  const instead = account
    .filter((entry) => entry.visibility === undefined || entry.visibility === "list")
    .map((entry) => entry.slug);
  return { offered: false, instead };
}
