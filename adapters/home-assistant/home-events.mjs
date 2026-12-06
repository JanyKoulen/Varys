// @ts-check
// Which Varys event a change in Home Assistant is: a doorbell pressed, motion, a door opened, a
// lock unlocked, someone coming home. Each name comes from what Home Assistant says the entity
// is (its domain and device class), never from a brand, so any doorbell or sensor Home Assistant
// has works the same way.

/**
 * An entity's state as this adapter keeps it. `changedAt` is when the state last changed, in
 * milliseconds since the epoch, by Home Assistant's clock.
 * @typedef {{ state: string, attributes: Record<string, unknown>, changedAt?: number }} EntityState
 */

/** A change to tell Varys. @typedef {{ name: string, data: string }} HomeEvent */

/** States an entity has while Home Assistant can't reach it, or doesn't know yet. */
const unsettled = new Set(["unavailable", "unknown"]);

/**
 * Binary sensors by device class: the event when it turns on, and when it turns off if that
 * matters too.
 * @type {Readonly<Record<string, { on: string, off?: string }>>}
 */
const binarySensors = {
  motion: { on: "motion" },
  occupancy: { on: "occupied" },
  presence: { on: "occupied" },
  door: { on: "door_opened", off: "door_closed" },
  garage_door: { on: "garage_opened", off: "garage_closed" },
  window: { on: "window_opened", off: "window_closed" },
  opening: { on: "opened", off: "closed" },
  smoke: { on: "smoke_detected" },
  carbon_monoxide: { on: "carbon_monoxide_detected" },
  gas: { on: "gas_detected" },
  moisture: { on: "water_leak" },
};

/** Covers that are a way in, by device class, as the word in their events. */
const coverWays = new Set(["door", "garage", "gate"]);

/** @type {Readonly<Record<string, string>>} */
const lockStates = { locked: "locked", unlocked: "unlocked", jammed: "lock_jammed" };

/** An event entity's state is the time of its last event; an older one is a restored state. */
const eventFreshMs = 60_000;

/**
 * The Varys event for an entity's change from `before` to `after`, or undefined when there is
 * none: the entity was just added, came back from being unavailable, or changed in a way
 * nobody would want to hear about.
 * @param {string} entityId
 * @param {EntityState | undefined} before
 * @param {EntityState | undefined} after
 * @param {number} now milliseconds since the epoch, by Home Assistant's clock if it can be
 * @returns {HomeEvent | undefined}
 */
export function eventFor(entityId, before, after, now) {
  if (before === undefined || after === undefined) return undefined;
  if (unsettled.has(after.state) || before.state === "unavailable") return undefined;
  // An event entity is "unknown" until its first event ever; anything else is still settling.
  if (before.state === "unknown" && domainOf(entityId) !== "event") return undefined;
  if (before.state === after.state) return undefined;
  const name = nameFor(entityId, before, after, now);
  return name === undefined ? undefined : { name, data: describe(entityId, after) };
}

/**
 * Every event the entity may send, so Varys can tell agents what a routine can run on.
 * @param {string} entityId
 * @param {EntityState} state
 * @returns {string[]}
 */
export function eventsOf(entityId, state) {
  const deviceClass = String(state.attributes.device_class ?? "");
  switch (domainOf(entityId)) {
    case "event":
      return deviceClass === "motion"
        ? ["motion", "person_seen"]
        : [eventEntityName(deviceClass, "")].filter((name) => name !== undefined);
    case "binary_sensor": {
      const names = binarySensors[deviceClass];
      if (names === undefined) return [];
      const on = binarySensorOn(entityId, names);
      return names.off === undefined ? [on] : [on, names.off];
    }
    case "lock":
      return Object.values(lockStates);
    case "cover":
      return coverWays.has(deviceClass) ? [`${deviceClass}_opened`, `${deviceClass}_closed`] : [];
    case "person":
      return ["came_home", "left_home"];
    default:
      return [];
  }
}

/** The domains whose entities can send events, for asking Home Assistant for only those. */
export const watchedDomains = ["binary_sensor", "cover", "event", "lock", "person"];

/**
 * @param {string} entityId
 * @param {EntityState} before
 * @param {EntityState} after
 * @param {number} now
 * @returns {string | undefined}
 */
function nameFor(entityId, before, after, now) {
  const deviceClass = String(after.attributes.device_class ?? "");
  switch (domainOf(entityId)) {
    case "event": {
      const at = Date.parse(after.state);
      if (!Number.isFinite(at) || Math.abs(now - at) > eventFreshMs) return undefined;
      return eventEntityName(deviceClass, String(after.attributes.event_type ?? ""));
    }
    case "binary_sensor": {
      const names = binarySensors[deviceClass];
      if (names === undefined) return undefined;
      if (after.state === "on") return binarySensorOn(entityId, names);
      return after.state === "off" ? names.off : undefined;
    }
    case "lock":
      return lockStates[after.state];
    case "cover":
      // Only once it is all the way open or closed, not while it moves.
      if (!coverWays.has(deviceClass)) return undefined;
      if (after.state === "open") return `${deviceClass}_opened`;
      return after.state === "closed" ? `${deviceClass}_closed` : undefined;
    case "person":
      // Away is "not_home" or the name of another zone, such as "work".
      if (after.state === "home") return "came_home";
      return before.state === "home" ? "left_home" : undefined;
    default:
      return undefined;
  }
}

/**
 * An event entity's event by its device class. A motion event that names a person, as camera
 * systems send for a person rather than any movement, is `person_seen`.
 * @param {string} deviceClass
 * @param {string} eventType
 * @returns {string | undefined}
 */
function eventEntityName(deviceClass, eventType) {
  switch (deviceClass) {
    case "doorbell":
      return "doorbell_pressed";
    case "button":
      return "button_pressed";
    case "motion":
      return eventType.includes("person") ? "person_seen" : "motion";
    default:
      return undefined;
  }
}

/**
 * An occupancy sensor that names a person, as camera systems make one per kind of thing they
 * detect (a person, a car, a dog), is `person_seen`.
 * @param {string} entityId
 * @param {{ on: string }} names
 */
function binarySensorOn(entityId, names) {
  return names.on === "occupied" && /(^|[._])person([._]|$)/.test(entityId)
    ? "person_seen"
    : names.on;
}

/** @param {string} entityId */
function domainOf(entityId) {
  return entityId.slice(0, entityId.indexOf("."));
}

/**
 * What happened, for the agent: the entity's name in Home Assistant, what kind of event it was
 * when it says, and its entity id, which the agent can use with Home Assistant's own tools.
 * @param {string} entityId
 * @param {EntityState} after
 */
function describe(entityId, after) {
  const label =
    typeof after.attributes.friendly_name === "string" ? after.attributes.friendly_name : entityId;
  const kind = domainOf(entityId) === "event" ? after.attributes.event_type : undefined;
  return `${label}${typeof kind === "string" && kind !== "" ? `: ${kind}` : ""} (${entityId})`.slice(
    0,
    2000,
  );
}
