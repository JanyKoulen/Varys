/**
 * What a device is doing, which decides who may speak there and where its microphone goes:
 *
 * - idle: the wake word listens; routines speak in turn.
 * - talking: a live conversation is open and hears everything.
 * - working: the conversation waits on the agent; it still hears "stop" or a change.
 * - asking: an agent waits for an answer; what is said goes to that agent alone.
 * - speaking: one queued message plays; nothing else starts until it is done.
 */
export type DeviceState = "idle" | "talking" | "working" | "asking" | "speaking";

/** Where a device's microphone goes right now. */
export type MicRoute = "wake word" | "conversation" | "answer";

export interface Conductor {
  state(deviceId: string): DeviceState;
  mic(deviceId: string): MicRoute;
  /**
   * Runs `turn` once everything queued before it on the device is done, so routines, agents
   * and questions never talk over each other. The device is speaking while it runs.
   */
  turn<T>(deviceId: string | undefined, turn: () => Promise<T>): Promise<T>;
  /**
   * Puts the device in `state` until the returned function is called. With `lingerMs` the
   * state holds a little longer, e.g. while the conversation may still repeat an answer.
   * An ask heard by its own `answer` listener takes the microphone away from the conversation.
   */
  enter(
    deviceId: string,
    state: "talking" | "working" | "asking",
    options?: { mic?: "answer" },
  ): (lingerMs?: number) => void;
  /** Called with each change of state, e.g. to show it in the log. */
  onChange(listener: (deviceId: string, state: DeviceState) => void): () => void;
  /** Resolves once every queued turn has finished. */
  settled(): Promise<void>;
}

interface Holds {
  talking: number;
  working: number;
  asking: number;
  speaking: number;
  answering: number;
}

/** No device, e.g. nothing is connected yet; its turns still go one at a time. */
const nowhere = "";

export function createConductor(): Conductor {
  const holds = new Map<string, Holds>();
  const queues = new Map<string, Promise<void>>();
  const listeners = new Set<(deviceId: string, state: DeviceState) => void>();
  const last = new Map<string, DeviceState>();

  const holdsOf = (deviceId: string) => {
    let held = holds.get(deviceId);
    if (held === undefined) {
      held = { talking: 0, working: 0, asking: 0, speaking: 0, answering: 0 };
      holds.set(deviceId, held);
    }
    return held;
  };

  const state = (deviceId: string): DeviceState => {
    const held = holds.get(deviceId);
    if (held === undefined) return "idle";
    if (held.asking > 0) return "asking";
    if (held.speaking > 0) return "speaking";
    if (held.working > 0) return "working";
    if (held.talking > 0) return "talking";
    return "idle";
  };

  const changed = (deviceId: string) => {
    const now = state(deviceId);
    if (last.get(deviceId) === now) return;
    last.set(deviceId, now);
    for (const listener of listeners) listener(deviceId, now);
  };

  const hold = (deviceId: string, key: keyof Holds) => {
    holdsOf(deviceId)[key] += 1;
    changed(deviceId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holdsOf(deviceId)[key] -= 1;
      changed(deviceId);
    };
  };

  return {
    state,
    mic(deviceId) {
      const held = holds.get(deviceId);
      if (held === undefined) return "wake word";
      if (held.answering > 0) return "answer";
      return held.talking > 0 ? "conversation" : "wake word";
    },
    turn(deviceId, turn) {
      const key = deviceId ?? nowhere;
      const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
        const release = deviceId === undefined ? () => {} : hold(deviceId, "speaking");
        try {
          return await turn();
        } finally {
          release();
        }
      });
      const done = run.then(
        () => {},
        () => {},
      );
      queues.set(key, done);
      void done.then(() => {
        if (queues.get(key) === done) queues.delete(key);
      });
      return run;
    },
    enter(deviceId, entered, options) {
      const releases = [hold(deviceId, entered)];
      if (options?.mic === "answer") releases.push(hold(deviceId, "answering"));
      let released = false;
      return (lingerMs) => {
        if (released) return;
        released = true;
        // The answer listener is done; only the state lingers.
        releases[1]?.();
        const release = releases[0] ?? (() => {});
        if (lingerMs === undefined || lingerMs <= 0) {
          release();
          return;
        }
        setTimeout(release, lingerMs).unref?.();
      };
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async settled() {
      while (queues.size > 0) {
        await Promise.all(queues.values());
      }
    },
  };
}
