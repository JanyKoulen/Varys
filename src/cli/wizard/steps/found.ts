import { listed } from "../../../core/words.js";
import type { FoundAgent } from "../../../setup/agents.js";
import { findServiceKey, type KeySource } from "../../../setup/service-key.js";
import { providerKeys } from "../../../voice/config.js";
import type { ProviderKey } from "../../../voice/provider.js";
import type { Prompter } from "../prompts.js";

/** A service's key that is already there, and where. */
export interface FoundKey {
  key: ProviderKey;
  source: KeySource;
}

/** The keys for Varys's cloud voices that are already in config.json or the environment. */
export function findKeys(config: unknown, env: NodeJS.ProcessEnv): FoundKey[] {
  return providerKeys().flatMap((key) => {
    const source = findServiceKey(config, key, env);
    return source === undefined ? [] : [{ key, source }];
  });
}

/**
 * What setup found without asking: the coding agents and the keys already on this computer.
 * Only lists; the steps after it decide what to do with each.
 */
export function showFound(p: Prompter, agents: readonly FoundAgent[], keys: readonly FoundKey[]) {
  const ready = agents.filter((agent) => agent.ready).map((agent) => agent.label);
  const missing = agents.filter((agent) => !agent.installed).map((agent) => agent.label);
  if (ready.length > 0) p.done(`Coding agents: ${listed(ready)}`);
  // There, but not signed in: saying it isn't set up here would send the user to install it.
  for (const agent of agents) {
    if (agent.installed && !agent.ready) p.note(agent.reason ?? `${agent.label} isn't ready`);
  }
  if (missing.length > 0) p.note(`Not set up here: ${listed(missing)}`);
  for (const { key, source } of keys) {
    p.done(
      source === "config"
        ? `${key.title} key in Varys's config.json`
        : `${key.title} key in your shell (${key.env})`,
    );
  }
}
