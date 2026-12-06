// @ts-check
// Home Assistant's WebSocket API, as far as this adapter needs it: log in with a token, keep
// every entity's state in the domains that can send events, and say when one changes. It asks
// with `subscribe_entities`, which sends every state once and then only what changed, and keeps
// trying while Home Assistant is away, as it is while it restarts.
// https://developers.home-assistant.io/docs/api/websocket/

/** @typedef {import("./home-events.mjs").EntityState} EntityState */

/**
 * @typedef {object} WatchOptions
 * @property {string} url Home Assistant's address, e.g. http://homeassistant.local:8123
 * @property {string} token a long-lived access token
 * @property {readonly string[]} domains the domains to keep, e.g. ["binary_sensor"]
 * @property {(states: ReadonlyMap<string, EntityState>) => void} onStates every state kept, each
 *   time Home Assistant sends them all: after logging in, and when entities are added or removed
 * @property {(entityId: string, before: EntityState, after: EntityState) => void} onChange
 * @property {(line: string) => void} log
 * @property {number} [retryMs] the first wait before trying again, doubling up to a minute
 * @property {number} [pingMs] how often to check that Home Assistant still answers, and how
 *   long to wait for its answer
 */

const maxRetryMs = 60_000;

/**
 * Watches Home Assistant until closed.
 * @param {WatchOptions} options
 * @returns {{ close(): void }}
 */
export function watchHome(options) {
  const { token, domains, onStates, onChange, log } = options;
  const origin = new URL(options.url).origin;
  const address = `${origin.replace(/^http/, "ws")}/api/websocket`;
  const firstRetryMs = options.retryMs ?? 1000;
  const pingMs = options.pingMs ?? 30_000;
  /** @type {Map<string, EntityState>} */
  const states = new Map();
  let retryMs = firstRetryMs;
  let closed = false;
  /** Why it last failed, said once rather than at every try. */
  let lastProblem = "";
  /** @type {WebSocket | undefined} */
  let socket;
  const loginWaitMs = 10_000;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry;

  /** @param {string} problem */
  const failed = (problem) => {
    if (problem !== lastProblem) log(problem);
    lastProblem = problem;
  };

  const connect = () => {
    let nextId = 1;
    let answered = true;
    let over = false;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let ping;
    /** Asks for the states of the watched domains, or, from a version that can't, for all. */
    let filtered = true;
    /** @type {WebSocket} */
    let current;

    /**
     * Ends this connection, at once rather than waiting for the socket to say it closed, which
     * it never does when Home Assistant's computer is gone. It tries again unless the token was
     * refused: trying that again only fills Home Assistant with failed logins.
     * @param {string} problem
     * @param {boolean} [again]
     */
    const end = (problem, again = true) => {
      if (over) return;
      over = true;
      clearInterval(ping);
      clearTimeout(loginWait);
      current?.close();
      if (closed) return;
      failed(problem);
      if (!again) return;
      retry = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, maxRetryMs);
    };
    // A computer that takes the connection but never asks for the token is not Home Assistant.
    const loginWait = setTimeout(
      () => end(`Home Assistant at ${origin} doesn't answer`),
      loginWaitMs,
    );
    /** @param {Record<string, unknown>} message */
    const send = (message) => current.send(JSON.stringify({ id: nextId++, ...message }));
    const subscribe = () =>
      send({ type: "subscribe_entities", ...(filtered ? { include: { domains } } : {}) });

    try {
      current = new WebSocket(address);
    } catch (error) {
      end(`Home Assistant's address doesn't work: ${errorText(error)}`);
      return;
    }
    socket = current;
    current.addEventListener("message", (message) => {
      if (over) return;
      answered = true;
      for (const item of parse(message.data)) {
        switch (item.type) {
          case "auth_required":
            current.send(JSON.stringify({ type: "auth", access_token: token }));
            break;
          case "auth_invalid":
            end(
              "Home Assistant didn't accept the token: make a new one in its profile, Security",
              false,
            );
            return;
          case "auth_ok":
            clearTimeout(loginWait);
            if (lastProblem !== "") log("Home Assistant is back");
            lastProblem = "";
            retryMs = firstRetryMs;
            // Home Assistant sends every state again, so anything removed meanwhile goes.
            states.clear();
            subscribe();
            ping = setInterval(() => {
              if (!answered) return end("Home Assistant stopped answering");
              answered = false;
              send({ type: "ping" });
            }, pingMs);
            break;
          case "result":
            if (item.success !== false) break;
            if (!filtered) {
              end(`Home Assistant refused to send states: ${errorText(item.error)}`);
              return;
            }
            filtered = false;
            subscribe();
            break;
          case "event":
            if (isRecord(item.event)) take(item.event);
            break;
        }
      }
    });
    current.addEventListener("error", () => end(`Can't reach Home Assistant at ${origin}`));
    current.addEventListener("close", () => end(`Lost Home Assistant at ${origin}`));
  };

  /**
   * One `subscribe_entities` message: `a` adds entities with their whole state, `c` changes
   * some, `r` removes some.
   * @param {Record<string, unknown>} event
   */
  const take = (event) => {
    if (isRecord(event.a) || Array.isArray(event.r)) {
      for (const [entityId, compressed] of Object.entries(isRecord(event.a) ? event.a : {})) {
        if (watched(entityId) && isRecord(compressed)) states.set(entityId, whole(compressed));
      }
      for (const entityId of Array.isArray(event.r) ? event.r : []) states.delete(String(entityId));
      onStates(states);
    }
    if (!isRecord(event.c)) return;
    for (const [entityId, diff] of Object.entries(event.c)) {
      const before = states.get(entityId);
      if (before === undefined || !isRecord(diff)) continue;
      const after = changed(before, diff);
      states.set(entityId, after);
      onChange(entityId, before, after);
    }
  };

  /** @param {string} entityId */
  const watched = (entityId) => domains.includes(entityId.slice(0, entityId.indexOf(".")));

  connect();
  return {
    close() {
      closed = true;
      clearTimeout(retry);
      socket?.close();
    },
  };
}

/**
 * A state as `subscribe_entities` first sends it: `s` the state, `a` the attributes.
 * @param {Record<string, unknown>} compressed
 * @returns {EntityState}
 */
function whole(compressed) {
  return {
    state: String(compressed.s ?? ""),
    attributes: isRecord(compressed.a) ? { ...compressed.a } : {},
    changedAt: secondsToMs(compressed.lc),
  };
}

/**
 * A state after a change: `+` holds what is new (`s`, and the attributes in `a` that changed),
 * `-` the attributes that are gone.
 * @param {EntityState} before
 * @param {Record<string, unknown>} diff
 * @returns {EntityState}
 */
function changed(before, diff) {
  const added = isRecord(diff["+"]) ? diff["+"] : {};
  const removed = isRecord(diff["-"]) && Array.isArray(diff["-"].a) ? diff["-"].a : [];
  const attributes = { ...before.attributes, ...(isRecord(added.a) ? added.a : {}) };
  for (const key of removed) delete attributes[String(key)];
  return {
    state: added.s === undefined ? before.state : String(added.s),
    attributes,
    changedAt: secondsToMs(added.lc) ?? before.changedAt,
  };
}

/**
 * A time as Home Assistant sends it, in seconds since the epoch.
 * @param {unknown} seconds
 */
function secondsToMs(seconds) {
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/**
 * Home Assistant's messages in one frame: one, or several in a list.
 * @param {unknown} data
 * @returns {Record<string, unknown>[]}
 */
function parse(data) {
  try {
    const parsed = JSON.parse(String(data));
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(isRecord);
  } catch {
    return [];
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} error */
function errorText(error) {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return String(error);
}
