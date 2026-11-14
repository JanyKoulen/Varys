import type { Agent, AgentReply, AgentRequest } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";

export interface RunQueueOptions {
  /** Runs allowed to wait while one is active. The oldest waiting run is dropped first. */
  maxPending?: number;
  /** Runs started per local calendar day. */
  maxRunsPerDay?: number;
  now?: () => Date;
}

export interface QueuedAgent extends Agent {
  pending(): number;
  runsToday(): number;
}

interface Waiting {
  request: AgentRequest;
  signal: AbortSignal | undefined;
  resolve: (reply: AgentReply) => void;
  onAbort: () => void;
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** Wraps an agent so that only one run happens at a time, with a short FIFO queue. */
export function createRunQueue(agent: Agent, options: RunQueueOptions = {}): QueuedAgent {
  const maxPending = options.maxPending ?? 3;
  const maxRunsPerDay = options.maxRunsPerDay ?? 100;
  const now = options.now ?? (() => new Date());
  const waiting: Waiting[] = [];
  let active = false;
  let day = dayKey(now());
  let started = 0;

  function countToday(): number {
    const today = dayKey(now());
    if (today !== day) {
      day = today;
      started = 0;
    }
    return started;
  }

  function release(entry: Waiting, reply: AgentReply): void {
    entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.resolve(reply);
  }

  async function execute(request: AgentRequest, signal: AbortSignal | undefined) {
    if (signal?.aborted) {
      return { ok: false, spoken: "", error: "cancelled" } satisfies AgentReply;
    }
    if (countToday() >= maxRunsPerDay) {
      return {
        ok: false,
        spoken: "",
        error: "daily_limit",
        detail: `reached the limit of ${maxRunsPerDay} runs today`,
      } satisfies AgentReply;
    }
    started += 1;
    try {
      return await agent.run(request, signal);
    } catch (error) {
      const message = errorMessage(error);
      return { ok: false, spoken: "", error: "crash", detail: message } satisfies AgentReply;
    }
  }

  async function drain(): Promise<void> {
    while (waiting.length > 0) {
      const next = waiting.shift();
      if (next === undefined) {
        break;
      }
      next.signal?.removeEventListener("abort", next.onAbort);
      next.resolve(await execute(next.request, next.signal));
    }
    active = false;
  }

  const open = agent.openSession?.bind(agent);
  const startVisible = agent.startVisible?.bind(agent);
  return {
    name: agent.name,
    available: () => agent.available(),
    // A session the user can see is theirs to drive: it isn't one of Varys's runs.
    ...(startVisible === undefined ? {} : { startVisible }),
    ...(open === undefined
      ? {}
      : {
          openSession(options) {
            const session = open(options);
            return {
              get alive() {
                return session.alive;
              },
              close: () => session.close(),
              ...(session.steer === undefined
                ? {}
                : { steer: (prompt: string) => session.steer?.(prompt) ?? false }),
              ...(session.compact === undefined
                ? {}
                : {
                    // Shortening the session is a run of the agent too.
                    compact: (focus: string, signal?: AbortSignal) => {
                      if (countToday() >= maxRunsPerDay) return Promise.resolve(false);
                      started += 1;
                      return session.compact?.(focus, signal) ?? Promise.resolve(false);
                    },
                  }),
              // Each turn counts as a run toward the daily limit.
              send(turn, signal) {
                if (countToday() >= maxRunsPerDay) {
                  return Promise.resolve({
                    ok: false,
                    spoken: "",
                    error: "daily_limit",
                    detail: `reached the limit of ${maxRunsPerDay} runs today`,
                  } satisfies AgentReply);
                }
                started += 1;
                return session.send(turn, signal);
              },
            };
          },
        }),
    pending: () => waiting.length,
    runsToday: countToday,

    run(request, signal) {
      // Its abort has already fired, so it would never leave the queue, yet could push out a
      // run that is really waiting.
      if (signal?.aborted) {
        return Promise.resolve({ ok: false, spoken: "", error: "cancelled" });
      }
      return new Promise<AgentReply>((resolve) => {
        const entry: Waiting = {
          request,
          signal,
          resolve,
          onAbort: () => {
            const index = waiting.indexOf(entry);
            if (index !== -1) {
              waiting.splice(index, 1);
              release(entry, { ok: false, spoken: "", error: "cancelled" });
            }
          },
        };
        signal?.addEventListener("abort", entry.onAbort, { once: true });
        waiting.push(entry);
        while (waiting.length > maxPending + (active ? 0 : 1)) {
          const dropped = waiting.shift();
          if (dropped !== undefined) {
            release(dropped, {
              ok: false,
              spoken: "",
              error: "busy",
              detail: "dropped because newer runs were waiting",
            });
          }
        }
        if (!active) {
          active = true;
          void drain();
        }
      });
    },
  };
}
