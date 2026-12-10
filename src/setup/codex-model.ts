import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  accountCodexModels,
  codexVersionIn,
  codexVersionNeeded,
  pickCodexModel,
  type RunCodex,
  refusedModelIn,
  saysCodexIsOutdated,
  tryCodexTurn,
} from "../agents/codex-models.js";
import { runCommand } from "../agents/process.js";
import { defined } from "../core/defined.js";
import type { VarysPaths } from "../core/paths.js";
import type { AgentError, AgentReply } from "../core/providers.js";
import { codexUpdateCommand } from "./codex-update.js";
import { parseAppConfig, readConfigFile, saveAgentModel } from "./config.js";
import { hookLocations } from "./hooks.js";

// Setup tries one short Codex turn on the model Varys runs Codex on: being signed in says
// nothing of whether the account may use that model, and one it refuses fails every run. When
// the account refuses it, setup picks one the account offers from Codex's own catalog, in
// Codex's own order, keeps it in config.json, and tries once more. A model may also need a
// newer Codex than the one installed, which an update fixes.

/** The installed Codex is too old for a model: its version, the one needed, and the update. */
export interface CodexUpdate {
  version?: string;
  needs?: string;
  /** The command that updates Codex, as it was installed. */
  command?: string;
}

/** What one test turn in setup said about Codex. */
export type CodexTurn =
  /** Codex answered on `model`, or on its own pick when that is unset. */
  | { kind: "answered"; model?: string }
  /**
   * The account refused `from` (Codex's own pick when unset), or the Codex installed is too old
   * for it (`update`); config.json now picks `to`.
   */
  | { kind: "switched"; from?: string; to: string; update?: CodexUpdate }
  /** As switched, but no other model could be found. */
  | { kind: "refused"; model?: string; update?: CodexUpdate }
  | { kind: "signed out" }
  /** The turn didn't finish, e.g. offline or out of time, so it says nothing of the model. */
  | { kind: "untested"; why: string };

export interface CodexTurnDependencies {
  paths: Pick<VarysPaths, "config" | "agent">;
  env: NodeJS.ProcessEnv;
  userHome?: string;
  /** One short Codex turn on `model`, or on Codex's own pick when unset. */
  tryTurn?: (model: string | undefined) => Promise<AgentReply>;
  /** Runs `codex`, for its version and model catalog. */
  run?: RunCodex;
  /** The command that updates Codex; by default, found from how it was installed. */
  updateCommand?: () => Promise<string | undefined>;
}

/** The model config.json sets for Codex; undefined when it sets none or can't be read. */
async function configuredModel(path: string): Promise<string | undefined> {
  try {
    return parseAppConfig(await readConfigFile(path)).agent.settings.codex?.model;
  } catch {
    return undefined;
  }
}

/**
 * Tries one short Codex turn on the model Varys runs it on. When the account refuses that
 * model, or the Codex installed is too old for it, picks the first one Codex lists for the
 * account that this Codex can run, keeps it in config.json and tries it once more. Resolves
 * with what it found.
 */
export async function settleCodexModel(deps: CodexTurnDependencies): Promise<CodexTurn> {
  const { paths, env } = deps;
  const tryTurn =
    deps.tryTurn ?? ((model) => tryCodexTurn({ cwd: paths.agent, env, ...defined({ model }) }));
  const model = await configuredModel(paths.config);
  const first = await tryTurn(model);
  if (first.error === undefined) return { kind: "answered", ...defined({ model }) };
  if (first.error === "auth") return { kind: "signed out" };
  const outdated = saysCodexIsOutdated(first.detail ?? "");
  if (first.error !== "model" && !outdated) {
    return { kind: "untested", why: untestedWords(first.error) };
  }

  // Varys passes the model it sets; without one, the refusal may name Codex's own pick.
  const refused = model ?? refusedModelIn(first.detail ?? "");
  const run = deps.run ?? defaultRun(env);
  const version = codexVersionIn((await run(["--version"])).stdout);
  const codexHome = dirname(hookLocations(env, deps.userHome ?? homedir()).codexConfig);
  const models = await accountCodexModels(run, join(codexHome, "models_cache.json"));
  const entry = models?.find((one) => one.slug === refused);
  const needs = entry === undefined ? undefined : codexVersionNeeded(entry, version);
  const update =
    needs !== undefined || outdated
      ? defined({
          version,
          needs,
          command: await (deps.updateCommand ?? (() => codexUpdateCommand(env)))(),
        })
      : undefined;
  const pick = models === undefined ? undefined : pickCodexModel(models, refused, version);
  const again = pick === undefined ? undefined : await tryTurn(pick);
  if (pick === undefined || again?.error === "model" || saysCodexIsOutdated(again?.detail ?? "")) {
    return { kind: "refused", ...defined({ model: refused, update }) };
  }
  await saveAgentModel(paths.config, "codex", pick);
  return { kind: "switched", ...defined({ from: refused, update }), to: pick };
}

function defaultRun(env: NodeJS.ProcessEnv): RunCodex {
  return async (args) => {
    const result = await runCommand("codex", args, { cwd: homedir(), env, timeoutMs: 30_000 });
    return {
      code: result.spawnError === undefined ? result.exitCode : null,
      stdout: result.stdout,
    };
  };
}

/** Why a test turn didn't finish, in words. */
function untestedWords(error: AgentError): string {
  if (error === "timeout") return "it took too long";
  if (error === "offline") return "no connection";
  if (error === "rate_limit") return "a usage limit";
  return "it stopped early";
}

/** The model a turn was on, in words. */
function modelWords(model: string | undefined): string {
  return model === undefined ? "Codex's default model" : `the model ${model}`;
}

/** "Codex 0.170.0 is too old for the model x", or with no version known, "This Codex …". */
function tooOld(update: CodexUpdate, model: string | undefined): string {
  const codex = update.version === undefined ? "This Codex" : `Codex ${update.version}`;
  const needs = update.needs === undefined ? "" : `, which needs ${update.needs} or later`;
  return `${codex} is too old for ${modelWords(model)}${needs}`;
}

/** The one way to update Codex, as words that follow "Fix: " or "To use it, ". */
function updateWords(update: CodexUpdate): string {
  return update.command === undefined
    ? "update Codex the way you installed it."
    : `update Codex with \`${update.command}\`.`;
}

/** The problem of a Codex too old for the model Varys runs it on, with its fix. */
export function codexTooOldProblem(
  update: CodexUpdate,
  model: string | undefined,
): { text: string; fix: string } {
  return {
    text: `${tooOld(update, model)}, so Varys's Codex runs fail.`,
    fix: updateWords(update),
  };
}

/** What setup says of a test turn that changed something; undefined when nothing did. */
export function codexTurnNews(turn: CodexTurn): string | undefined {
  if (turn.kind !== "switched") return undefined;
  if (turn.update !== undefined) {
    return `${tooOld(turn.update, turn.from)}, so Varys now runs Codex on ${turn.to}. To use ${turn.from ?? "it"}, ${updateWords(turn.update)}`;
  }
  return `Your Codex account refused ${modelWords(turn.from)}, so Varys now runs Codex on ${turn.to}, one it offers.`;
}

/** The problem a test turn found, with its fix; undefined when it found none. */
export function codexTurnProblem(
  turn: CodexTurn,
  config: string,
): { text: string; fix: string } | undefined {
  if (turn.kind === "signed out") {
    return { text: "Codex is signed out.", fix: "run `codex login`." };
  }
  if (turn.kind !== "refused") return undefined;
  if (turn.update !== undefined) return codexTooOldProblem(turn.update, turn.model);
  return {
    text: `Codex is signed in, but your account refused ${modelWords(turn.model)}, so Varys's Codex runs fail.`,
    fix: `in Codex, type /model to see the models your account offers, and set one as agent.codex.model in ${config}.`,
  };
}
