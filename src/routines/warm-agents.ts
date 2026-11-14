import type { Agent, AgentSession } from "../core/providers.js";
import type { Routine } from "./routine.js";

/** An agent started ahead of its routine, with its tools already loaded. */
export interface WarmAgent {
  runId: string;
  session: AgentSession;
}

/**
 * Agents started before their routine fires, so a run that follows soon skips the start-up:
 * the light going on starts the walk-in's agent, and the walk-in a few seconds later uses it.
 * Each is used for one run, and closed if its routine doesn't fire in time.
 */
export interface WarmAgents {
  /**
   * Starts an agent for the routine, unless one started with the same settings is still
   * waiting, in which case it waits longer. Returns whether it started one.
   */
  start(routine: Routine, agent: Agent): boolean;
  /** Takes the agent waiting for the routine, if it was started with its current settings. */
  take(routine: Routine, agent: string): WarmAgent | undefined;
  /** Closes every agent still waiting. */
  close(): Promise<void>;
}

export interface WarmAgentsOptions {
  newRunId: () => string;
  /** How long an agent waits for its routine before it is closed. */
  waitMs: number;
}

interface Waiting extends WarmAgent {
  /** What the agent was started with; a routine edited since needs a fresh one. */
  key: string;
  timer: NodeJS.Timeout;
}

/** The parts of a routine an agent process is started with. */
function settingsKey(routine: Routine, agent: string): string {
  return JSON.stringify([agent, routine.tools, routine.model, routine.maxTurns]);
}

export function createWarmAgents(options: WarmAgentsOptions): WarmAgents {
  const waiting = new Map<string, Waiting>();

  /** Takes the routine's agent off the list, whatever its state. */
  const remove = (name: string): Waiting | undefined => {
    const entry = waiting.get(name);
    if (entry === undefined) return undefined;
    waiting.delete(name);
    clearTimeout(entry.timer);
    return entry;
  };

  return {
    start(routine, agent) {
      if (agent.openSession === undefined) return false;
      const key = settingsKey(routine, agent.name);
      const current = waiting.get(routine.name);
      if (current?.key === key && current.session.alive) {
        current.timer.refresh();
        return false;
      }
      void remove(routine.name)?.session.close();
      const runId = options.newRunId();
      const session = agent.openSession({
        runId,
        tools: routine.tools,
        ...(routine.model === undefined ? {} : { model: routine.model }),
        ...(routine.maxTurns === undefined ? {} : { maxTurns: routine.maxTurns }),
      });
      const timer = setTimeout(() => {
        if (waiting.get(routine.name)?.session === session) {
          void remove(routine.name)?.session.close();
        }
      }, options.waitMs);
      timer.unref?.();
      waiting.set(routine.name, { key, runId, session, timer });
      return true;
    },

    take(routine, agent) {
      const entry = remove(routine.name);
      if (entry === undefined) return undefined;
      if (entry.key !== settingsKey(routine, agent) || !entry.session.alive) {
        void entry.session.close();
        return undefined;
      }
      return { runId: entry.runId, session: entry.session };
    },

    async close() {
      const entries = [...waiting.keys()].flatMap((name) => remove(name) ?? []);
      await Promise.all(entries.map((entry) => entry.session.close()));
    },
  };
}
