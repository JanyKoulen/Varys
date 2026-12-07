import type { AgentKind } from "../agents/kind.js";
import {
  agentKinds,
  agentLabel,
  agentShortLabel,
  loginAdvice,
  noAgentId,
} from "../agents/kinds.js";
import { createRunQueue } from "../agents/run-queue.js";
import type { Agent } from "../core/providers.js";
import type { AppConfig } from "../setup/config.js";
import { defaultCliCommand } from "../setup/doctor.js";
import { agentsNeedingLogin } from "./login-state.js";

// The agents Varys runs: the built-in kinds and any config.json adds, each behind a run queue
// that caps the runs nobody asked for, in Varys's own folder or in a project's. With
// `agent.default: "none"` Varys has no agent of its own, and the user's sessions use its tools.

export interface Agents {
  kinds: readonly AgentKind[];
  /** Every agent, by id, run in Varys's own folder. */
  all: Record<string, Agent>;
  /** Varys's own agent's id; undefined with `agent.default: "none"`. */
  own: string | undefined;
  /** Its names, for the live voice to say who answers. */
  ownLabels: { label: string; shortLabel: string | undefined } | undefined;
  /** The default agent in a folder: Varys's own, or a project's for a task started there. */
  in(folder: string): Agent | undefined;
  /** Varys's own agent with a queue of its own, so its runs never wait behind any other. */
  apart(): Agent | undefined;
}

/** The agents Varys runs in `home`, its own folder, and in a project's folder when asked. */
export function createAgents(
  config: AppConfig,
  home: string,
  language: string | undefined,
): Agents {
  const kinds = agentKinds(config.agent.custom);
  const all = agentsIn(config, kinds, home, language);
  const own = config.agent.default === noAgentId ? undefined : config.agent.default;
  return {
    kinds,
    all,
    own,
    ownLabels:
      own === undefined
        ? undefined
        : { label: agentLabel(own, kinds), shortLabel: agentShortLabel(own, kinds) },
    in: (folder) =>
      (folder === home ? all : agentsIn(config, kinds, folder, language))[config.agent.default],
    apart: () => (own === undefined ? undefined : agentsIn(config, kinds, home, language)[own]),
  };
}

/** The agents Varys runs in `cwd`, by id. */
function agentsIn(
  config: AppConfig,
  kinds: readonly AgentKind[],
  cwd: string,
  language: string | undefined,
): Record<string, Agent> {
  const shared = { maxUnaskedRunsPerHour: config.agent.maxUnaskedRunsPerHour };
  const cli = defaultCliCommand();
  return Object.fromEntries(
    kinds.map((kind) => [
      kind.id,
      createRunQueue(
        kind.create({
          cwd,
          cli,
          settings: config.agent.settings[kind.id] ?? {},
          language,
        }),
        shared,
      ),
    ]),
  );
}

export interface OwnAgentCheck {
  agents: Agents;
  config: AppConfig;
  home: string;
  /** Varys's state file, which keeps whether an agent's last run failed to log in. */
  state: string;
  trace: (line: string) => void;
  ready: (line: string) => void;
  warn: (line: string) => void;
}

/** Whether Varys's own agent can run, for the start banner: ready, or what is wrong with it. */
export async function checkOwnAgent(check: OwnAgentCheck): Promise<void> {
  const { agents, config, home, trace, ready, warn } = check;
  const { own, kinds } = agents;
  if (own === undefined) {
    trace(`  agent: none, folder ${home}`);
    ready("no agent of its own: your sessions use Varys's tools");
    return;
  }
  const agentModel = config.agent.settings[own]?.model;
  trace(`  agent: ${own}, model ${agentModel ?? "its default"}, folder ${home}`);
  const availability = await agents.all[config.agent.default]?.available();
  const needsLogin = await agentsNeedingLogin(check.state);
  if (availability?.ok && needsLogin[own] !== undefined) {
    warn(`${loginAdvice(own, kinds)} (its last run failed to log in).`);
  } else if (availability?.ok) {
    ready(`${agentLabel(own, kinds)} ready`);
  } else {
    warn(`${agentLabel(own, kinds)}: ${availability?.reason ?? "not configured"}`);
  }
}
