import type { InboxResult } from "../agents/session-inbox.js";
import type { AgentRegistry } from "../chats/agent-registry.js";
import type { ControlHandlers } from "../control/control-server.js";
import { placeOf, reservedEventNames, type VarysEvent } from "../core/events.js";
import { nearObjectEvents, objectEventWords } from "../core/objects.js";
import { stoppedSound } from "../core/sounds.js";
import { errorMessage } from "../core/unknown.js";
import { createWatches, defaultWatchMs, type Watch, watchMessage } from "../senses/watches.js";
import type { Places } from "../server/places.js";

// "Tell me when the doorbell rings": an agent or a script waits once for something Varys can
// sense. Nothing runs and no tokens are used until it happens; then Varys says the line it was
// given and tells the session that waited. src/senses/watches.ts keeps the list.

export interface WaitsParts {
  /** Which sound an event name is, for `when`, e.g. "Microwave oven" for `microwave_oven`. */
  sounds?: {
    heardAs(name: string): string | undefined;
    soundsNear(name: string): string[];
  };
  places?: Pick<Places, "list">;
  agents: Pick<AgentRegistry, "get">;
  /** Writes words to an open session's inbox. */
  deliverTo: (inbox: string, text: string) => Promise<InboxResult>;
  speak: (text: string, deviceId?: string) => Promise<void>;
  /** The event as the log says it. */
  describe: (event: VarysEvent) => string;
  nameOf: (deviceId: string) => string;
  /** The time of day as the session is told it, e.g. "18:04:31". */
  clock: () => string;
  log: (line: string) => void;
  now: () => number;
}

export interface Waits {
  when: ControlHandlers["when"];
  list: ControlHandlers["watches"];
  cancel: NonNullable<ControlHandlers["cancelWhen"]>;
  /** The event names waited for now, so the microphones listen for any that is a sound. */
  events(): string[];
  /** Something happened: each wait for it is kept, and said and told in the background. */
  happened(event: VarysEvent): void;
}

export function createWaits(parts: WaitsParts): Waits {
  const { log } = parts;
  const watches = createWatches({ now: parts.now });

  /** What Varys keeps an eye or an ear out for while something waits for `event`. */
  function lookoutFor(event: string): string | undefined {
    const sees = objectEventWords(event);
    if (sees !== undefined) return `watching for ${sees}`;
    const hears = parts.sounds?.heardAs(event);
    if (hears !== undefined) return `listening for ${hears}`;
    const sound = stoppedSound(event);
    const stops = sound === undefined ? undefined : parts.sounds?.heardAs(sound);
    return stops === undefined ? undefined : `listening for ${stops} to stop`;
  }

  /** For a name Varys can't sense, the closest it can: `cell_phone_appeared` for `phone_appeared`. */
  function namesNear(event: string): string[] {
    if (reservedEventNames.includes(event) || event === "lights_on") return [];
    const sounds = parts.sounds?.soundsNear(event) ?? [];
    const things = nearObjectEvents(event);
    const thingFirst = /_(appeared|appears|arrived|arrives|seen|gone|left|leaves)$/.test(event);
    return (thingFirst ? [...things, ...sounds] : [...sounds, ...things]).slice(0, 3);
  }

  /** What was waited for happened: say the line, and tell the session that waited. */
  async function keep(watch: Watch, event: VarysEvent): Promise<void> {
    const where = placeOf(event) ?? watch.place;
    const session = watch.agent === undefined ? undefined : parts.agents.get(watch.agent.id);
    log(`${watch.event} happened, which ${watch.by} was waiting for`);
    const telling =
      session?.socket === undefined || session.state === "ended"
        ? undefined
        : parts.deliverTo(
            session.socket,
            watchMessage(watch, parts.describe(event), parts.clock()),
          );
    // Said now and as asked: it is about this moment, whoever is in the room.
    if (watch.say !== undefined) await parts.speak(watch.say, where);
    if (watch.agent === undefined) return;
    const sent = await telling;
    if (sent?.sent === true) log(`told ${watch.agent.name} that ${watch.event} happened`);
    else log(`couldn't tell ${watch.agent.name} that ${watch.event} happened: it has closed`);
  }

  return {
    async when(request) {
      const known = parts.places?.list().map((place) => place.id);
      if (request.place !== undefined && known !== undefined && !known.includes(request.place)) {
        throw new Error(`There is no place called ${request.place}; there is ${known.join(", ")}.`);
      }
      const by = request.agent?.name ?? request.by ?? "a script";
      const lookout = lookoutFor(request.event);
      const near = lookout === undefined ? namesNear(request.event) : [];
      const watch = watches.add({
        event: request.event,
        ...(lookout === undefined ? {} : { lookout }),
        ...(near.length === 0 ? {} : { near }),
        ...(request.place === undefined ? {} : { place: request.place }),
        ...(request.say === undefined ? {} : { say: request.say }),
        ...(request.agent === undefined ? {} : { agent: request.agent }),
        by,
        withinMs: request.withinMs ?? defaultWatchMs,
      });
      const hours = Math.round(((watch.until - parts.now()) / 3_600_000) * 10) / 10;
      const place = watch.place === undefined ? "" : ` in ${parts.nameOf(watch.place)}`;
      const senses = lookout === undefined ? "" : ` (${lookout})`;
      log(`waiting for ${watch.event}${senses}${place} for ${by}, up to ${hours} h`);
      return watch;
    },

    list: async () => watches.list(),

    async cancel(event) {
      const stopped = watches.stop(event);
      for (const watch of stopped) log(`stopped waiting for ${watch.event} for ${watch.by}`);
      return stopped;
    },

    events: () => watches.list().map((watch) => watch.event),

    happened(event) {
      for (const watch of watches.fire(event)) {
        keep(watch, event).catch((error: unknown) =>
          log(`couldn't follow up on ${watch.event}: ${errorMessage(error)}`),
        );
      }
    },
  };
}
