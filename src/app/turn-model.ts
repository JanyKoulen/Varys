import type { FetchLike } from "../core/http.js";
import { installModel, isModelInstalled } from "../core/model-store.js";
import { explainNetworkError } from "../setup/network-error.js";
import { turnModel } from "../voice/model-catalog.js";
import { loadTurnModel, type TurnModel } from "../voice/turn-model.js";

// The turn model, which hears whether the user is done talking or only pausing: loaded in the
// background, and downloaded first if setup hasn't (8 MB). Until it is in, or if it can't be,
// conversations go by the words and pauses as before.

export interface TurnModelParts {
  modelsDir: string;
  /** What it downloads with; a stand-in in tests. */
  fetch?: FetchLike;
  trace: (line: string) => void;
}

/** Starts loading the turn model; the function returned gives it once it is in. */
export function startTurnModel(parts: TurnModelParts): () => TurnModel | undefined {
  const { modelsDir, trace } = parts;
  let model: TurnModel | undefined;
  const load = async () => {
    if (!(await isModelInstalled(modelsDir, turnModel))) {
      await installModel(turnModel, { modelsDir, fetch: parts.fetch });
    }
    model = await loadTurnModel(modelsDir);
    trace("  turn model ready: Varys hears whether you're done or only pausing");
  };
  load().catch((error: unknown) => {
    const why = explainNetworkError(error, turnModel.url);
    trace(`  turn model unavailable, conversations go by pauses: ${why}`);
  });
  return () => model;
}
