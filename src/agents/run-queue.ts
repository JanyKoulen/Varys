import { defined } from "../core/defined.js";
import type { Agent, AgentReply, AgentRequest } from "../core/providers.js";
import { errorMessage } from "../core/unknown.js";

export interface RunQueueOptions {
  /**
   * Runs allowed to wait while one is active. When too many wait, the oldest run Varys started by
   * itself is dropped first; one the user asked for only when nothing else waits.
   */
  maxPending?: number;
  /**
   * Runs Varys starts by itself (not `asked`) allowed in any hour, in case something keeps
   * starting them. What the user asks for is never held back.
   */
  maxUnaskedRunsPerHour?: number;
  now?: () => Date;
}

export interface QueuedAgent extends Agent {
  pending(): number;
  /** Runs Varys started by itself in the last hour. */
  unaskedRunsThisHour(): number;
}

interface Waiting {
  request: AgentRequest;
  signal: AbortSignal | undefined;
  resolve: (reply: AgentReply) => void;
  onAbort: () => void;
}

const hourMs = 60 * 60 * 1000;

/**
 * Wraps an agent so that only one run happens at a time, with a short queue. What the user asks
 * for waits ahead of runs Varys starts by itself, such as a routine, and is the last to be dropped
 * when too many wait, the way an operating system lets what someone is waiting on go first.
 */
export function createRunQueue(agent: Agent, options: RunQueueOptions = {}): QueuedAgent {
  const maxPending = options.maxPending ?? 3;
  const maxUnasked = options.maxUnaskedRunsPerHour ?? 60;
  const now = options.now ?? (() => new Date());
  const waiting: Waiting[] = [];
  let active = false;
  /** When each unasked run of the last hour started. */
  let unasked: number[] = [];

  function countUnasked(): number {
    const since = now().getTime() - hourMs;
    unasked = unasked.filter((at) => at > since);
    return unasked.length;
  }

  /**
   * Whether a run may start, counting it if so. The user's own requests always may; runs Varys
   * starts by itself stop once too many started within the hour.
   */
  function mayStart(asked: boolean | undefined): boolean {
    if (asked === true) return true;
    if (countUnasked() >= maxUnasked) return false;
    unasked.push(now().getTime());
    return true;
  }

  const tooMany = {
    ok: false,
    spoken: "",
    error: "run_limit",
    detail: `${maxUnasked} runs Varys started by itself in the last hour; nobody asked for them (agent.maxUnaskedRunsPerHour in config.json)`,
  } satisfies AgentReply;

  const byVarys = (entry: Waiting) => entry.request.asked !== true;

  /** In line: the user's request after theirs, ahead of the runs Varys started by itself. */
  function enqueue(entry: Waiting): void {
    const firstOwn = byVarys(entry) ? -1 : waiting.findIndex(byVarys);
    if (firstOwn === -1) waiting.push(entry);
    else waiting.splice(firstOwn, 0, entry);
  }

  /** The run that makes room: the oldest Varys started by itself, else the oldest waiting. */
  function makeRoom(): Waiting | undefined {
    const own = waiting.findIndex(byVarys);
    return waiting.splice(own === -1 ? 0 : own, 1)[0];
  }

  function release(entry: Waiting, reply: AgentReply): void {
    entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.resolve(reply);
  }

  async function execute(request: AgentRequest, signal: AbortSignal | undefined) {
    if (signal?.aborted) {
      return { ok: false, spoken: "", error: "cancelled" } satisfies AgentReply;
    }
    if (!mayStart(request.asked)) return { ...tooMany };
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
    ...defined({ startVisible }),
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
                    // Shortening the session is a run of the agent too, one nobody asked for.
                    compact: (focus: string, signal?: AbortSignal) => {
                      if (!mayStart(false)) return Promise.resolve(false);
                      return session.compact?.(focus, signal) ?? Promise.resolve(false);
                    },
                  }),
              send(turn, signal) {
                if (!mayStart(turn.asked)) return Promise.resolve({ ...tooMany });
                return session.send(turn, signal);
              },
            };
          },
        }),
    pending: () => waiting.length,
    unaskedRunsThisHour: countUnasked,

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
        enqueue(entry);
        while (waiting.length > maxPending + (active ? 0 : 1)) {
          const dropped = makeRoom();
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
