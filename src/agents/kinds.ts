import { claudeCodeKind } from "./claude-code.js";
import { codexKind } from "./codex.js";
import { type CommandAgentSpec, commandAgentKind } from "./command.js";
import type { AgentKind } from "./kind.js";

/** The agents Varys works with out of the box. The first one is the default. */
export const builtInAgents: readonly AgentKind[] = [claudeCodeKind, codexKind];

/** The built-in agents, and the command-line agents config.json adds, by id. */
export function agentKinds(custom: Readonly<Record<string, CommandAgentSpec>> = {}): AgentKind[] {
  return [
    ...builtInAgents,
    ...Object.entries(custom).map(([id, spec]) => commandAgentKind(id, spec)),
  ];
}

/** The agent Varys uses when config.json names none. */
export const defaultAgentId = claudeCodeKind.id;

/**
 * `agent.default` for Varys to start no agent of its own. It still hears, sees and speaks: the
 * user's own sessions use its tools, and what the user says goes to the session they work in.
 */
export const noAgentId = "none";

/** The agent with this id, among `kinds`. */
export function findAgentKind(
  id: string | undefined,
  kinds: readonly AgentKind[] = builtInAgents,
): AgentKind | undefined {
  return id === undefined ? undefined : kinds.find((kind) => kind.id === id);
}

/** An agent's full name, e.g. "Claude Code"; the id itself for an agent Varys doesn't know. */
export function agentLabel(id: string, kinds: readonly AgentKind[] = builtInAgents): string {
  return findAgentKind(id, kinds)?.label ?? id;
}

/** What one of an agent's sessions is called aloud, e.g. "Claude"; undefined if unknown. */
export function agentShortLabel(
  id: string | undefined,
  kinds: readonly AgentKind[] = builtInAgents,
): string | undefined {
  return findAgentKind(id, kinds)?.shortLabel;
}

/** What a user does when an agent's login has expired. */
export function loginAdvice(id: string, kinds: readonly AgentKind[] = builtInAgents): string {
  return (
    findAgentKind(id, kinds)?.loginAdvice ?? `${agentLabel(id, kinds)} needs you to log in again`
  );
}
